import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNumber, IsOptional, Max, Min } from 'class-validator';
import { PaymentStatus, UserRole } from '@vtu/types';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { SettingsService } from '../../settings/services/settings.service';
import { Payment } from '../entities/payment.entity';

class UpdateWalletFundingFeeDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** Fee amount in naira. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100_000)
  amount?: number;
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/funding-fee')
export class AdminFundingFeeController {
  constructor(
    private readonly settingsService: SettingsService,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
  ) {}

  private feeQuery() {
    return this.paymentRepo
      .createQueryBuilder('p')
      .where('p.status = :status', { status: PaymentStatus.COMPLETED })
      .andWhere("NULLIF(p.metadata->>'feeKobo', '') IS NOT NULL");
  }

  private async sumFee(since?: Date) {
    const qb = this.feeQuery();
    if (since) qb.andWhere('COALESCE(p.verifiedAt, p.createdAt) >= :since', { since });
    const row = await qb
      .select("COALESCE(SUM((p.metadata->>'feeKobo')::bigint), 0)", 'total')
      .addSelect('COUNT(*)', 'count')
      .getRawOne<{ total: string; count: string }>();
    return { totalKobo: Number(row?.total ?? 0), count: Number(row?.count ?? 0) };
  }

  @Get()
  @ApiOperation({ summary: 'Get the wallet funding fee settings (admin)' })
  async getFee() {
    const settings = await this.settingsService.getWalletFundingFee();
    return { success: true, data: settings };
  }

  @Get('collected')
  @ApiOperation({ summary: 'Total wallet funding fee collected as platform revenue (admin)' })
  async getCollected() {
    const now = new Date();
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const month = new Date(now);
    month.setDate(1);
    month.setHours(0, 0, 0, 0);
    const [all, todayTotal, monthTotal] = await Promise.all([
      this.sumFee(),
      this.sumFee(today),
      this.sumFee(month),
    ]);
    return {
      success: true,
      data: {
        ...all,
        todayKobo: todayTotal.totalKobo,
        todayCount: todayTotal.count,
        monthKobo: monthTotal.totalKobo,
        monthCount: monthTotal.count,
      },
    };
  }

  @Post()
  @ApiOperation({ summary: 'Turn the wallet funding fee on or off and set its amount (admin)' })
  async updateFee(@Body() dto: UpdateWalletFundingFeeDto) {
    const settings = await this.settingsService.updateWalletFundingFee({
      enabled: dto.enabled,
      amountKobo: dto.amount !== undefined ? Math.round(dto.amount * 100) : undefined,
    });
    return { success: true, data: settings };
  }
}
