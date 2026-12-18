import { Controller, Get, Post, Body, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import type { z } from 'zod';
import { ReferralsService } from '../services/referrals.service';
import {
  ReferralCommissionStatus,
} from '../entities/referral-commission.entity';
import { ReferralTrigger } from '../entities/referral-award.entity';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { UserRole, ServiceType } from '@vtu/types';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { updateReferralSettingsSchema } from '@vtu/validation';
import {
  ReferralCommissionDuration,
  type ReferralCommissionSettings,
} from '../../settings/services/settings.service';

type UpdateReferralSettingsDto = z.infer<typeof updateReferralSettingsSchema>;

@Controller('public/referral-program')
export class ReferralPublicController {
  constructor(private readonly referralsService: ReferralsService) {}

  @Get()
  @ApiOperation({ summary: 'Public referral programme status (no auth) — powers the register-page banner' })
  async getPublicStatus() {
    const settings = await this.referralsService.getSettings();
    return {
      success: true,
      data: {
        enabled: settings.enabled,
        trigger: settings.trigger as string,
        referrerBonusKobo: settings.referrerBonusKobo,
        refereeBonusKobo: settings.refereeBonusKobo,
        commissionEnabled: settings.commission.enabled,
        // Service names only. Rates stay private.
        commissionServices: Object.entries(settings.commission.services)
          .filter(([, rate]) => rate > 0)
          .map(([service]) => service),
      },
    };
  }
}

@ApiTags('Referrals')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('referrals')
export class ReferralsController {
  constructor(private readonly referralsService: ReferralsService) {}

  @Get('stats')
  @ApiOperation({ summary: 'Get my referral code, count, bonuses and commissions' })
  async getStats(@CurrentUser('id') userId: string) {
    const stats = await this.referralsService.getStats(userId);
    return { success: true, data: stats };
  }
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/referral-settings')
export class ReferralSettingsController {
  constructor(private readonly referralsService: ReferralsService) {}

  @Get()
  @ApiOperation({ summary: 'Get referral programme settings (admin)' })
  async getSettings() {
    const settings = await this.referralsService.getSettings();
    return { success: true, data: settings };
  }

  @Post()
  @ApiOperation({ summary: 'Update referral programme settings (admin)' })
  async updateSettings(
    @Body(new ZodValidationPipe(updateReferralSettingsSchema)) dto: UpdateReferralSettingsDto,
  ) {
    const commission = dto.commission
      ? this.toCommissionPatch(dto.commission)
      : undefined;

    const settings = await this.referralsService.updateSettings({
      enabled: dto.enabled,
      trigger: dto.trigger as ReferralTrigger | undefined,
      referrerBonusKobo: dto.referrerBonus !== undefined ? Math.round(dto.referrerBonus * 100) : undefined,
      refereeBonusKobo: dto.refereeBonus !== undefined ? Math.round(dto.refereeBonus * 100) : undefined,
      minPurchaseAmountKobo:
        dto.minPurchaseAmount !== undefined ? Math.round(dto.minPurchaseAmount * 100) : undefined,
      commission,
    });
    return { success: true, data: settings };
  }

  private toCommissionPatch(
    dto: NonNullable<UpdateReferralSettingsDto['commission']>,
  ): Partial<ReferralCommissionSettings> {
    const { minMargin, monthlyCap, services, ...rest } = dto;
    return {
      ...rest,
      duration: rest.duration as ReferralCommissionDuration | undefined,
      services: services as Partial<Record<ServiceType, number>> | undefined,
      minMarginKobo: minMargin !== undefined ? Math.round(minMargin * 100) : undefined,
      monthlyCapKobo: monthlyCap !== undefined ? Math.round(monthlyCap * 100) : undefined,
    };
  }
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
@Controller('admin/referral-commissions')
export class ReferralCommissionAdminController {
  constructor(private readonly referralsService: ReferralsService) {}

  @Get()
  @ApiOperation({ summary: 'Commission totals and recent commission rows (admin)' })
  async list(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
  ) {
    const pageNumber = Math.max(1, Number(page) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number(limit) || 25));
    const statusFilter =
      status && Object.values(ReferralCommissionStatus).includes(status as ReferralCommissionStatus)
        ? (status as ReferralCommissionStatus)
        : undefined;

    const data = await this.referralsService.getAdminCommissions({
      page: pageNumber,
      limit: limitNumber,
      status: statusFilter,
    });
    return { success: true, data, meta: { page: pageNumber, limit: limitNumber } };
  }

  @Post('retry')
  @ApiOperation({ summary: 'Retry commission credits/reversals left pending (admin)' })
  async retry() {
    const data = await this.referralsService.retryPendingCommissions();
    return { success: true, data };
  }
}
