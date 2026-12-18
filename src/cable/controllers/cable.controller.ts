import { Controller, Get, Post, Body, UseGuards, Headers, Query } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiHeader, ApiQuery } from '@nestjs/swagger';
import { CableService } from '../services/cable.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { CableSubscribeDto, CableVerifyDto, cableSubscribeSchema, cableVerifySchema } from '@vtu/validation';

@ApiTags('Cable')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('cable')
export class CableController {
  constructor(private readonly cableService: CableService) {}

  @Get('providers')
  @ApiOperation({ summary: 'Get available cable TV providers' })
  async getProviders() {
    const providers = await this.cableService.getCableProviders();
    return { success: true, data: providers };
  }

  @Get('plans')
  @ApiOperation({ summary: 'Get available cable plans (bouquets)' })
  @ApiQuery({ name: 'providerCode', required: false })
  async getPlans(@Query('providerCode') providerCode?: string) {
    const plans = await this.cableService.getCablePlans(providerCode);
    return { success: true, data: plans };
  }

  @Post('verify')
  @ApiOperation({ summary: 'Verify a smartcard number' })
  async verify(@Body(new ZodValidationPipe(cableVerifySchema)) dto: CableVerifyDto) {
    const result = await this.cableService.verifyCustomer(dto);
    return result;
  }

  @Post('subscribe')
  @ApiOperation({ summary: 'Subscribe to a cable plan' })
  @ApiHeader({ name: 'idempotency-key', required: true })
  async subscribe(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(cableSubscribeSchema)) dto: CableSubscribeDto,
    @Headers('idempotency-key') idempotencyKey: string,
  ) {
    if (!idempotencyKey) {
      return {
        success: false,
        error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' },
      };
    }

    const result = await this.cableService.subscribe(userId, dto, idempotencyKey);
    return {
      success: result.status !== 'failed',
      data: result,
    };
  }
}