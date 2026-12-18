import { Controller, Get, Post, Body, UseGuards, Headers } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiHeader } from '@nestjs/swagger';
import { EducationService } from '../services/education.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { EducationPurchaseDto, educationPurchaseSchema } from '@vtu/validation';

@ApiTags('Education')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('education')
export class EducationController {
  constructor(private readonly educationService: EducationService) {}

  @Get('products')
  @ApiOperation({ summary: 'Get available education products (WAEC PINs)' })
  async getProducts() {
    const products = await this.educationService.getProducts();
    return { success: true, data: products };
  }

  @Post('purchase')
  @ApiOperation({ summary: 'Purchase an education product (e.g. WAEC result checker PIN)' })
  @ApiHeader({ name: 'idempotency-key', required: true })
  async purchase(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(educationPurchaseSchema)) dto: EducationPurchaseDto,
    @Headers('idempotency-key') idempotencyKey: string,
  ) {
    if (!idempotencyKey) {
      return {
        success: false,
        error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' },
      };
    }

    const result = await this.educationService.purchase(userId, dto, idempotencyKey);
    return {
      success: result.status !== 'failed',
      data: result,
    };
  }
}
