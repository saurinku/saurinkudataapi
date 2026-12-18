import { Controller, Get, Post, Body, UseGuards, Headers, Query } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiHeader } from '@nestjs/swagger';
import { DataService } from '../services/data.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { DataPurchaseDto, dataPurchaseSchema } from '@vtu/validation';

@ApiTags('Data')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('data')
export class DataController {
  constructor(private readonly dataService: DataService) {}

  @Get('networks')
  @ApiOperation({ summary: 'Get available networks' })
  async getNetworks() {
    const networks = await this.dataService.getNetworks();
    return { success: true, data: networks };
  }

  @Get('plans')
  @ApiOperation({ summary: 'Get available data plans' })
  async getDataPlans(@Query('network') network?: string) {
    const plans = await this.dataService.getDataPlans(network);
    return { success: true, data: plans };
  }

  @Post('purchase')
  @ApiOperation({ summary: 'Purchase data plan' })
  @ApiHeader({ name: 'idempotency-key', required: true })
  async purchase(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(dataPurchaseSchema)) dto: DataPurchaseDto,
    @Headers('idempotency-key') idempotencyKey: string,
  ) {
    if (!idempotencyKey) {
      return {
        success: false,
        error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' },
      };
    }

    const result = await this.dataService.purchase(userId, dto, idempotencyKey);
    return {
      success: result.status !== 'failed',
      data: result,
    };
  }
}
