import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { redeemCouponSchema, RedeemCouponDto } from '@vtu/validation';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { CouponsService } from '../services/coupons.service';

@ApiTags('Wallet Funding')
@ApiBearerAuth()
@Controller('wallet/funding/coupon')
export class CouponsController {
  constructor(private readonly couponsService: CouponsService) {}

  /** Apply a coupon code issued by an admin. Credits the wallet at once. */
  @Post('redeem')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Redeem a wallet funding coupon' })
  async redeem(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(redeemCouponSchema)) dto: RedeemCouponDto,
  ) {
    const data = await this.couponsService.redeem(userId, dto.code);
    return { success: true, message: data.message, data };
  }
}
