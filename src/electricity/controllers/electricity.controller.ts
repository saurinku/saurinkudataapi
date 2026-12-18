import { Controller, Get, Post, Body, UseGuards, Headers, Query } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiHeader, ApiQuery } from '@nestjs/swagger';
import { ElectricityService } from '../services/electricity.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { ElectricityPayDto, ElectricityVerifyDto, electricityPaySchema, electricityVerifySchema } from '@vtu/validation';
import { MeterType } from '@vtu/types';

@ApiTags('Electricity')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('electricity')
export class ElectricityController {
  constructor(private readonly electricityService: ElectricityService) {}

  @Get('discos')
  @ApiOperation({ summary: 'Get available electricity distribution companies' })
  async getDiscos() {
    const discos = await this.electricityService.getDiscos();
    return { success: true, data: discos };
  }

  @Get('tariffs')
  @ApiOperation({ summary: 'Get available tariffs' })
  @ApiQuery({ name: 'discoCode', required: false })
  @ApiQuery({ name: 'meterType', required: false, enum: ['PREPAID', 'POSTPAID'] })
  async getTariffs(@Query('discoCode') discoCode?: string, @Query('meterType') meterType?: MeterType) {
    const tariffs = await this.electricityService.getTariffs(discoCode, meterType);
    return { success: true, data: tariffs };
  }

  @Post('verify')
  @ApiOperation({ summary: 'Verify a meter number' })
  async verify(@Body(new ZodValidationPipe(electricityVerifySchema)) dto: ElectricityVerifyDto) {
    const result = await this.electricityService.verifyMeter(dto);
    // Wrap in consistent format all UI endpoints expect
    return { success: true, data: result };
  }

  @Post('pay')
  @ApiOperation({ summary: 'Pay an electricity bill' })
  @ApiHeader({ name: 'idempotency-key', required: true })
  async pay(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(electricityPaySchema)) dto: ElectricityPayDto,
    @Headers('idempotency-key') idempotencyKey: string,
  ) {
    if (!idempotencyKey) {
      return {
        success: false,
        error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' },
      };
    }

    const result = await this.electricityService.pay(userId, dto, idempotencyKey);
    return {
      success: result.status !== 'failed',
      data: result,
    };
  }
}