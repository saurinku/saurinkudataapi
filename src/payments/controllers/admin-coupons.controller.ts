import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { UserRole } from '@vtu/types';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { CouponsService } from '../services/coupons.service';

class CreateCouponDto {
  /** Coupon value in naira. */
  @IsNumber()
  @Min(1)
  @Max(10_000_000)
  amount!: number;

  /** Optional: restrict the coupon to one customer email. */
  @IsOptional()
  @IsEmail()
  userEmail?: string;

  @IsOptional()
  @IsIn(['FREE', 'PURCHASED'])
  kind?: 'FREE' | 'PURCHASED';

  /** YYYY-MM-DD (optional expiry at end of that day). */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  expiresAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;

  /** Optional custom code. Generated when empty. */
  @IsOptional()
  @IsString()
  @MaxLength(24)
  code?: string;
}

class BulkCreateCouponDto {
  /** FIXED: same amount for all. RANDOM: random between minAmount and maxAmount. CHOICE: amounts list. */
  @IsOptional()
  @IsIn(['FIXED', 'RANDOM', 'CHOICE'])
  amountMode?: 'FIXED' | 'RANDOM' | 'CHOICE';

  /** Coupon value in naira (used when amountMode is FIXED or empty). */
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10_000_000)
  amount?: number;

  /** Lowest value in naira for random amounts. */
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10_000_000)
  minAmount?: number;

  /** Highest value in naira for random amounts. */
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10_000_000)
  maxAmount?: number;

  /** Values in naira to pick from, in order, when amountMode is CHOICE. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsNumber({}, { each: true })
  @Min(1, { each: true })
  @Max(10_000_000, { each: true })
  amounts?: number[];

  /** Number of coupons to generate for the event. */
  @IsInt()
  @Min(1)
  @Max(500)
  quantity!: number;

  /** Event the coupons are made for. */
  @IsString()
  @MaxLength(120)
  eventName!: string;

  @IsOptional()
  @IsIn(['FREE', 'PURCHASED'])
  kind?: 'FREE' | 'PURCHASED';

  /** YYYY-MM-DD (optional expiry at end of that day). */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  expiresAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;

  /** Optional code prefix (default SRK). */
  @IsOptional()
  @IsString()
  @MaxLength(12)
  prefix?: string;

  /** Optional list of exact custom codes instead of generated codes. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(24, { each: true })
  codes?: string[];
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
@Controller('admin/coupons')
export class AdminCouponsController {
  constructor(private readonly couponsService: CouponsService) {}

  @Get()
  @ApiOperation({ summary: 'List wallet funding coupons (admin, finance)' })
  async list(
    @Query('batchId') batchId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.couponsService.list({ batchId, from, to });
    return { success: true, data };
  }

  @Get('report')
  @ApiOperation({ summary: 'Coupon report totals with an optional date range (admin, finance)' })
  async report(
    @Query('batchId') batchId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.couponsService.report({ batchId, from, to });
    return { success: true, data };
  }

  @Get('export')
  @ApiOperation({ summary: 'Download coupon history as CSV (admin, finance)' })
  async exportCsv(
    @Res() res: Response,
    @Query('batchId') batchId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const csv = await this.couponsService.exportCsv({ batchId, from, to });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="saurinku-coupons.csv"');
    res.send(csv);
  }

  @Post('batch/:batchId/void')
  @ApiOperation({ summary: 'Void all active coupons in a batch (admin, finance)' })
  async voidBatch(@Param('batchId', ParseUUIDPipe) batchId: string) {
    const data = await this.couponsService.voidBatch(batchId);
    return {
      success: true,
      data,
      message: `${data.voided} coupon${data.voided === 1 ? '' : 's'} voided`,
    };
  }

  @Post()
  @ApiOperation({ summary: 'Generate a wallet funding coupon for a customer (admin, finance)' })
  async create(
    @CurrentUser() actor: { id: string; email?: string; role?: string; roles?: string[] },
    @Body() dto: CreateCouponDto,
  ) {
    const expiresAt = this.parseExpiry(dto.expiresAt);
    const data = await this.couponsService.create(actor, {
      amountKobo: Math.round(dto.amount * 100),
      assignedUserEmail: dto.userEmail ?? null,
      kind: dto.kind,
      expiresAt,
      note: dto.note ?? null,
      code: dto.code ?? null,
    });
    return { success: true, data, message: 'Coupon created' };
  }

  @Post('bulk')
  @ApiOperation({ summary: 'Generate many coupons for an event (admin, finance)' })
  async createBulk(
    @CurrentUser() actor: { id: string; email?: string; role?: string; roles?: string[] },
    @Body() dto: BulkCreateCouponDto,
  ) {
    const expiresAt = this.parseExpiry(dto.expiresAt);
    const data = await this.couponsService.createBulk(actor, {
      amountMode: dto.amountMode ?? 'FIXED',
      amountKobo: dto.amount !== undefined ? Math.round(dto.amount * 100) : null,
      minAmountKobo: dto.minAmount !== undefined ? Math.round(dto.minAmount * 100) : null,
      maxAmountKobo: dto.maxAmount !== undefined ? Math.round(dto.maxAmount * 100) : null,
      amountsKobo: dto.amounts ? dto.amounts.map((value) => Math.round(value * 100)) : null,
      quantity: dto.quantity,
      eventName: dto.eventName,
      kind: dto.kind,
      expiresAt,
      note: dto.note ?? null,
      prefix: dto.prefix ?? null,
      codes: dto.codes ?? null,
    });
    return {
      success: true,
      data,
      message: `${data.coupons.length} coupons created for ${data.eventName}`,
    };
  }

  private parseExpiry(value?: string): Date | null {
    if (!value || !value.trim()) return null;
    const raw = value.trim();
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? new Date(`${raw}T23:59:59.999Z`)
      : new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException('Expiry date is not valid.');
    }
    return parsed;
  }

  @Post(':id/void')
  @ApiOperation({ summary: 'Void an unused coupon (admin, finance)' })
  async void(@Param('id', ParseUUIDPipe) id: string) {
    const data = await this.couponsService.void(id);
    return { success: true, data, message: 'Coupon voided' };
  }

  @Post(':id/expire')
  @ApiOperation({ summary: 'Expire an unused coupon now (admin, finance)' })
  async expire(@Param('id', ParseUUIDPipe) id: string) {
    const data = await this.couponsService.expire(id);
    return { success: true, data, message: 'Coupon expired' };
  }
}
