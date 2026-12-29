import {
  Body,
  Controller,
  Get,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { UserRole } from '@vtu/types';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { PricingService } from '../services/pricing.service';

class PricingRuleDto {
  /** Negative sells at a discount: -2 is 2% below the provider cost. */
  @IsOptional()
  @IsNumber()
  @Min(-100)
  @Max(100)
  markupPercent?: number;

  /** Negative is a rebate taken off the purchase, e.g. -50_000 = ₦500 off. */
  @IsOptional()
  @IsInt()
  @Min(-1_000_000)
  @Max(1_000_000)
  feeKobo?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000)
  roundUpKobo?: number;
}

class UpdatePricingDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsObject()
  default?: PricingRuleDto;

  /** Per-service overrides, e.g. { "DATA": { "markupPercent": 7 } }. */
  @IsOptional()
  @IsObject()
  services?: Record<string, PricingRuleDto>;

  /** Per-network airtime provider discount in percent, e.g. { "MTN": 2 }. */
  @IsOptional()
  @IsObject()
  airtimeDiscounts?: Record<string, number>;

  /** Per-service visibility, e.g. { "CABLE": false } hides Cable TV. */
  @IsOptional()
  @IsObject()
  visible?: Record<string, boolean>;
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/pricing')
export class PricingController {
  constructor(private readonly pricing: PricingService) {}

  @Get()
  @ApiOperation({
    summary: 'Get the purchase pricing policy and the rule per service (admin)',
    description:
      'markupPercent is added to the aggregator cost (negative = discount, -2 is 2% off), feeKobo is a flat platform fee (negative = rebate), roundUpKobo rounds the priced amount (100 = whole naira).',
  })
  async getPricing() {
    const data = await this.pricing.getEffectivePricing();
    return { success: true, data };
  }

  @Post()
  @ApiOperation({
    summary: 'Update the purchase pricing policy (admin)',
    description:
      'Partial update. Body: { enabled?, default?: { markupPercent?, feeKobo?, roundUpKobo? }, services?: { DATA?: {...}, ... }, visible?: { CABLE?: false, ... } }.'
  })
  async updatePricing(@Body() dto: UpdatePricingDto) {
    await this.pricing.updateSettings(dto);
    const data = await this.pricing.getEffectivePricing();
    return { success: true, data };
  }
}
