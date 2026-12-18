import { registerAs } from '@nestjs/config';

export default registerAs('app', () => ({
  name: process.env['APP_NAME'] || 'SaurinkuData',
  port: parseInt(process.env['PORT'] || process.env['APP_PORT'] || '3000', 10),
  environment: process.env['NODE_ENV'] || 'development',
  frontendUrl: process.env['FRONTEND_URL'] || 'http://localhost:3001',
  logLevel: process.env['LOG_LEVEL'] || 'debug',
}));
