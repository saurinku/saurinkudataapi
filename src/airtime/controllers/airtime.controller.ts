import { Controller, Get, Post, Body, UseGuards, Headers } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiHeader } from '@nestjs/swagger';
import { AirtimeService } from '../services/airtime.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AirtimePurchaseDto, airtimePurchaseSchema } from '@vtu/validation';

@ApiTags('Airtime')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('airtime')
export class AirtimeController {
  constructor(private readonly airtimeService: AirtimeService) {}

  @Get('networks')
  @ApiOperation({ summary: 'Get available networks' })
  async getNetworks() {
    const networks = await this.airtimeService.getNetworks();
    return { success: true, data: networks };
  }

  @Post('purchase')
  @ApiOperation({ summary: 'Purchase airtime' })
  @ApiHeader({ name: 'idempotency-key', required: true })
  async purchase(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(airtimePurchaseSchema)) dto: AirtimePurchaseDto,
    @Headers('idempotency-key') idempotencyKey: string,
  ) {
    if (!idempotencyKey) {
      return {
        success: false,
        error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' },
      };
    }

    const result = await this.airtimeService.purchase(userId, dto, idempotencyKey);
    return {
      success: result.status !== 'failed',
      data: result,
    };
  }
}
