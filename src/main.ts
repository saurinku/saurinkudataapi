import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from './auth/cookies';

/**
 * Refuse to start in production with unsafe or missing settings. A weak JWT
 * secret, the simulated funding provider or sandbox gateway URLs would put
 * real accounts and money at risk.
 */
function assertProductionConfig(configService: ConfigService): string[] {
  const problems: string[] = [];
  const env = (name: string): string => (configService.get<string>(name) ?? '').trim();

  const isWeakSecret = (value: string): boolean =>
    value.length < 32 ||
    /dev-access-secret|dev-refresh-secret|change-in-production/i.test(value);

  const access = env('JWT_ACCESS_SECRET');
  const refresh = env('JWT_REFRESH_SECRET');
  if (!access || isWeakSecret(access)) {
    problems.push('JWT_ACCESS_SECRET must be a random value of at least 32 characters');
  }
  if (!refresh || isWeakSecret(refresh)) {
    problems.push('JWT_REFRESH_SECRET must be a random value of at least 32 characters');
  }
  if (access && refresh && access === refresh) {
    problems.push('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different');
  }

  const databaseUrl = env('DATABASE_URL');
  if (!databaseUrl || databaseUrl.includes('vtu_password@localhost')) {
    problems.push('DATABASE_URL must point to the production database');
  }

  const frontendUrl = env('FRONTEND_URL');
  if (!/^https:\/\//i.test(frontendUrl) || /localhost|127\.0\.0\.1/i.test(frontendUrl)) {
    problems.push('FRONTEND_URL must be the public https address of the web app');
  }

  if (/^true$/i.test(env('FUNDING_SIMULATION'))) {
    problems.push('FUNDING_SIMULATION must be false in production');
  }
  const fundingProvider = env('FUNDING_PROVIDER').toLowerCase();
  if (fundingProvider === 'simulated') {
    problems.push('FUNDING_PROVIDER must not be simulated in production');
  }
  if (fundingProvider === 'monnify') {
    for (const key of ['MONNIFY_API_KEY', 'MONNIFY_SECRET_KEY', 'MONNIFY_CONTRACT_CODE']) {
      if (!env(key)) problems.push(`${key} must be set for Monnify funding`);
    }
  }
  if (fundingProvider === 'paystack') {
    const paystackKey = env('PAYSTACK_SECRET_KEY');
    if (!paystackKey || /^sk_test_/i.test(paystackKey)) {
      problems.push('PAYSTACK_SECRET_KEY must be a live Paystack key in production');
    }
  }
  if (env('MONNIFY_BASE_URL').toLowerCase().includes('sandbox')) {
    problems.push('MONNIFY_BASE_URL must be the live Monnify URL in production');
  }

  // Bill vendors must be live too: the sandbox VTPass endpoint and Pairgate's
  // test mode report success without real delivery.
  const vtpassEnv = env('VTPASS_ENV').toLowerCase();
  const vtpassLiveUrl = /^https:\/\//i.test(vtpassEnv) && !/sandbox/i.test(vtpassEnv);
  const pairgateLive =
    !!env('PAIRGATE_API_KEY') && !/^true$/i.test(env('PAIRGATE_TEST_MODE'));
  if (vtpassEnv !== 'production' && !vtpassLiveUrl && !pairgateLive) {
    problems.push(
      'Set VTPASS_ENV=production or a live PAIRGATE_API_KEY for bills in production',
    );
  }
  if (/^true$/i.test(env('PAIRGATE_TEST_MODE'))) {
    problems.push('PAIRGATE_TEST_MODE must be false in production');
  }

  if (!env('RESEND_API_KEY')) {
    problems.push('RESEND_API_KEY must be set so verification and reset emails are delivered');
  }
  if (!env('REDIS_URL') || /localhost|127\.0\.0\.1/i.test(env('REDIS_URL'))) {
    problems.push('REDIS_URL must point to the production Redis server');
  }

  return problems;
}

async function bootstrap() {
  // rawBody is required for the Paystack webhook HMAC signature verification
  const app = await NestFactory.create(AppModule, { bufferLogs: true, rawBody: true });
  const configService = app.get(ConfigService);
  const port = parseInt(process.env['PORT'] || process.env['APP_PORT'] || '3000', 10);
  const appName = configService.get<string>('APP_NAME', 'SaurinkuData');
  const environment = configService.get<string>('NODE_ENV', 'development');

  if (environment === 'production') {
    const problems = assertProductionConfig(configService);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`Production config: ${problem}`);
      process.exit(1);
    }
  }

  app.use(helmet());

  // Behind the reverse proxy, trust one forwarded hop so rate limits and
  // audit logs see the real client IP instead of the proxy address.
  if (environment === 'production') {
    app.getHttpAdapter().getInstance().set('trust proxy', 1);
  }

  const allowedOrigin = configService
    .get<string>('FRONTEND_URL', 'http://localhost:3001')
    .replace(/\/$/, '');

  // The login cookie is sent by the browser. Reject state-changing requests
  // that come from another site, including when COOKIE_SAMESITE=none.
  app.use((req: any, res: any, next: () => void) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const cookieHeader = typeof req.headers?.cookie === 'string' ? req.headers.cookie : '';
    const usesAuthCookie =
      cookieHeader.includes(`${ACCESS_TOKEN_COOKIE}=`) ||
      cookieHeader.includes(`${REFRESH_TOKEN_COOKIE}=`);
    if (!usesAuthCookie) return next();
    let origin = typeof req.headers?.origin === 'string' ? req.headers.origin.replace(/\/$/, '') : '';
    if (!origin && typeof req.headers?.referer === 'string') {
      try {
        origin = new URL(req.headers.referer).origin;
      } catch {
        origin = '';
      }
    }
    const requestOrigin = `${req.protocol}://${req.get?.('host') ?? req.headers?.host ?? ''}`;
    if (!origin || (origin !== allowedOrigin && origin !== requestOrigin)) {
      res.status(403).json({ success: false, message: 'Request origin is not allowed' });
      return;
    }
    next();
  });

  app.enableCors({
    origin: allowedOrigin,
    credentials: true,
  });
  app.setGlobalPrefix('api/v1');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // API documentation is public, so keep it out of production.
  if (environment !== 'production') {
    const config = new DocumentBuilder()
      .setTitle(appName)
      .setDescription('VTU & Bill Payment Platform API')
      .setVersion('1.0')
      .addBearerAuth()
      .addApiKey({ type: 'apiKey', name: 'X-Api-Key', in: 'header' }, 'api-key')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
  }

  app.enableShutdownHooks();
  await app.listen(port);
  console.log(`🚀 ${appName} running on: http://localhost:${port}`);
  if (environment !== 'production') {
    console.log(`📚 Swagger docs: http://localhost:${port}/api/docs`);
  }
}

bootstrap();
