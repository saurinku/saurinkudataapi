import { Controller, Get, Post, Body, UseGuards, Headers } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiHeader } from '@nestjs/swagger';
import { InsuranceService } from '../services/insurance.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { InsurancePurchaseDto, insurancePurchaseSchema } from '@vtu/validation';

@ApiTags('Insurance')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('insurance')
export class InsuranceController {
  constructor(private readonly insuranceService: InsuranceService) {}

  @Get('options')
  @ApiOperation({ summary: 'Get available third-party motor insurance options' })
  async getOptions() {
    const options = await this.insuranceService.getOptions();
    return { success: true, data: options };
  }

  @Post('purchase')
  @ApiOperation({ summary: 'Purchase third-party motor insurance' })
  @ApiHeader({ name: 'idempotency-key', required: true })
  async purchase(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(insurancePurchaseSchema)) dto: InsurancePurchaseDto,
    @Headers('idempotency-key') idempotencyKey: string,
  ) {
    if (!idempotencyKey) {
      return {
        success: false,
        error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' },
      };
    }

    const result = await this.insuranceService.purchase(userId, dto, idempotencyKey);
    return {
      success: result.status !== 'failed',
      data: result,
    };
  }
}
