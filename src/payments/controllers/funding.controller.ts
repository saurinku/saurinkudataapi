import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  RawBodyRequest,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Request } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { ConfigService } from '@nestjs/config';

import { FundingService } from '../services/funding.service';
import { IdentityVerificationService } from '../services/identity-verification.service';
import { AdminAlertsService } from '../../notifications/services/admin-alerts.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import {
  fundWalletSchema,
  FundWalletDto,
  createKycAccountSchema,
  CreateKycAccountDto,
  verifyIdentitySchema,
  VerifyIdentityDto,
} from '@vtu/validation';
import { Payment } from '../entities/payment.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

@ApiTags('Wallet Funding')
@Controller('wallet/funding')
export class FundingController {
  private readonly logger = new Logger(FundingController.name);

  constructor(
    private readonly fundingService: FundingService,
    private readonly identityVerificationService: IdentityVerificationService,
    private readonly adminAlerts: AdminAlertsService,
    private readonly configService: ConfigService,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
  ) {}

  /**
   * The customer's funding details: static bank transfer account (Monnify),
   * KYC status, CBN limits, or the hosted checkout mode.
   */
  @Get('account')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get my wallet funding account and limits' })
  async account(@CurrentUser('id') userId: string) {
    const data = await this.fundingService.getFundingAccount(userId);
    return { success: true, data };
  }

  /** Start a funding checkout. Returns a hosted URL, or simulated flow in dev. */
  @Post('initialize')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Initialize a wallet funding payment' })
  async initialize(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(fundWalletSchema)) dto: FundWalletDto,
  ) {
    const result = await this.fundingService.initialize(userId, dto.amount);
    return { success: true, data: result };
  }

  /**
   * Monnify one-time dynamic account number (no KYC needed). The customer
   * transfers the exact amount before the account expires.
   */
  @Post('dynamic-account')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a one-time dynamic account number for funding' })
  async dynamicAccount(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(fundWalletSchema)) dto: FundWalletDto,
  ) {
    const result = await this.fundingService.createDynamicAccount(userId, dto.amount);
    return { success: true, data: result };
  }

  /**
   * Customer check for their static reserved account. Reads the transfers
   * from Monnify and credits any paid transfer the webhook missed.
   */
  @Post('account/requery')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check my reserved account for missed Monnify transfers' })
  async requeryAccount(@CurrentUser('id') userId: string) {
    const { summary, message } = await this.fundingService.requeryMonnifyAccountForCustomer(
      userId,
    );
    return { success: true, message, data: summary };
  }

  /**
   * Customer check for one of their own Monnify payments. Used after a
   * transfer to a one-time dynamic account, when the webhook has not arrived.
   * Monnify is asked for the real status and the wallet is credited if paid.
   */
  @Post('payments/:reference/requery')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check one of my Monnify payments and credit it if paid' })
  async requeryPayment(
    @CurrentUser('id') userId: string,
    @Param('reference') reference: string,
  ) {
    const data = await this.fundingService.requeryMonnifyPaymentForCustomer(
      userId,
      reference,
    );
    return { success: true, message: data.message, data };
  }

  /**
   * Dev/test only: completes a simulated gateway charge for a pending payment.
   * Rejected whenever a real gateway is configured.
   */
  @Post('simulate-pay')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Simulate a successful funding payment (dev only)' })
  async simulatePay(
    @CurrentUser('id') userId: string,
    @Body() body: { reference?: string },
  ) {
    if (!body?.reference || typeof body.reference !== 'string') {
      throw new BadRequestException('reference is required');
    }
    const result = await this.fundingService.simulatePayment(userId, body.reference);
    return { success: true, data: result };
  }

  /**
   * Verify the saved BVN and/or NIN. Used for simulated and Paystack funding,
   * where no bank transfer account opening proves the identity. The tier goes
   * up only after the check passes.
   */
  @Post('verify-identity')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify saved BVN/NIN with an identity check' })
  async verifyIdentity(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(verifyIdentitySchema)) body: VerifyIdentityDto,
  ) {
    const data = await this.identityVerificationService.verifyIdentity(userId, body);
    return { success: true, message: data.message, data };
  }

  /**
   * KYC via a reserved bank transfer account. The customer supplies one
   * identity number (BVN or NIN) and a date of birth. A successful account
   * creation proves the identity, so the account is marked verified. The
   * number is not stored on our platform.
   */
  @Post('kyc')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Complete KYC by creating a reserved account' })
  async kyc(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(createKycAccountSchema)) dto: CreateKycAccountDto,
  ) {
    const data = await this.fundingService.createKycAccount(userId, dto);
    return { success: true, message: 'Your identity is verified.', data };
  }

  /** Recent funding attempts for the current user (status polling). */
  @Get('payments')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List my funding payments' })
  async myPayments(@CurrentUser('id') userId: string) {
    const payments = await this.paymentRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      take: 20,
      select: ['id', 'reference', 'amount', 'status', 'gateway', 'metadata', 'createdAt', 'verifiedAt'],
    });
    return { success: true, data: payments };
  }

  /**
   * Paystack webhook. Unauthenticated; verified via x-paystack-signature
   * (HMAC-SHA512 of the raw body with the secret key). Requires rawBody.
   */
  @Post('webhook')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Paystack webhook receiver' })
  async webhook(@Req() req: RawBodyRequest<Request>) {
    const secretKey = this.configService.get<string>('PAYSTACK_SECRET_KEY');
    const signature = req.headers['x-paystack-signature'];

    if (!secretKey) {
      throw new BadRequestException('Payment gateway not configured');
    }
    if (typeof signature !== 'string' || !req.rawBody) {
      throw new BadRequestException('Invalid webhook request');
    }

    const expected = createHmac('sha512', secretKey).update(req.rawBody).digest('hex');
    const a = Buffer.from(signature, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      this.logger.warn('Rejected Paystack webhook: signature mismatch');
      void this.adminAlerts.alert({
        title: 'Webhook rejected: Paystack signature mismatch',
        message: 'A Paystack webhook arrived with an invalid signature and was rejected.',
        metadata: { provider: 'paystack' },
      });
      throw new BadRequestException('Invalid signature');
    }

    const event = req.rawBody.toString('utf8');
    let parsed: { event?: string; data?: Record<string, unknown> };
    try {
      parsed = JSON.parse(event);
    } catch {
      throw new BadRequestException('Invalid webhook payload');
    }

    await this.fundingService.handlePaystackWebhook({
      event: parsed.event ?? '',
      data: parsed.data ?? {},
    });
    return { received: true };
  }

  /**
   * Monnify webhook. Unauthenticated; verified via monnify-signature
   * (HMAC-SHA512 of the raw body). Credits the wallet on bank transfers to
   * the customer's reserved account.
   */
  @Post('webhook/monnify')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Monnify webhook receiver' })
  async monnifyWebhook(@Req() req: RawBodyRequest<Request>) {
    if (!req.rawBody) {
      throw new BadRequestException('Invalid webhook request');
    }
    const signatureHeader = req.headers['monnify-signature'];
    const signature = Array.isArray(signatureHeader)
      ? signatureHeader[0]
      : signatureHeader;
    await this.fundingService.handleMonnifyWebhook(req.rawBody, signature);
    return { received: true };
  }
}
