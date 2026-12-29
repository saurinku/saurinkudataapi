import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  Res,
  ParseUUIDPipe,
  UseGuards,
  BadRequestException,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AdminOpsService } from '../services/admin-ops.service';
import { AdminReportsService, ReportFilters } from '../services/admin-reports.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { ServiceType, TransactionStatus, UserRole } from '@vtu/types';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { ProviderStatus } from '@vtu/types';

const ROUTABLE_SERVICE_VALUES = ['AIRTIME', 'DATA', 'CABLE', 'ELECTRICITY'] as const;

/**
 * Keys must be service names; values are aggregator codes (or null to revert
 * to priority-based selection). The whitelist keeps unknown services out;
 * the routing service validates each aggregator code (adapter registered,
 * credentials configured, provider active).
 */
class UpdateRoutingDto {
  // @IsOptional() lets null through (validation skipped) — that means "revert
  // to priority-based selection". @IsString() registers the property in the
  // whitelist pipe and rejects non-string values.
  @IsOptional()
  @IsString()
  AIRTIME?: string | null;

  @IsOptional()
  @IsString()
  DATA?: string | null;

  @IsOptional()
  @IsString()
  CABLE?: string | null;

  @IsOptional()
  @IsString()
  ELECTRICITY?: string | null;
}

class UpdateProviderDto {
  @IsOptional()
  @IsIn(Object.values(ProviderStatus))
  status?: ProviderStatus;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  priority?: number;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

class ReportQueryDto {
  @IsOptional()
  from?: string;

  @IsOptional()
  to?: string;

  @IsOptional()
  @IsIn(Object.values(ServiceType))
  serviceType?: ServiceType;

  @IsOptional()
  @IsIn(Object.values(TransactionStatus))
  status?: TransactionStatus;
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin')
export class AdminOpsController {
  constructor(
    private readonly opsService: AdminOpsService,
    private readonly reportsService: AdminReportsService,
  ) {}

  // ---- Provider management (§35) ----

  @Get('providers')
  @ApiOperation({ summary: 'List providers with health stats (admin)' })
  async getProviders() {
    const providers = await this.opsService.getProviders();
    return { success: true, data: providers };
  }

  // NOTE: static routes must be declared before parameterized ones —
  // otherwise POST /providers/routing matches providers/:id and gets
  // validated against UpdateProviderDto.
  @Get('providers/balances')
  @ApiOperation({ summary: 'Live aggregator wallet balance (admin)' })
  async getProviderBalances() {
    const data = await this.opsService.getProviderBalances();
    return { success: true, data };
  }

  @Get('providers/routing')
  @ApiOperation({ summary: 'Get per-service aggregator routing + selectable aggregators (admin)' })
  async getRouting() {
    const data = await this.opsService.getAggregatorRouting();
    return { success: true, data };
  }

  @Get('providers/selection-stats')
  @ApiOperation({
    summary: 'Aggregator selection-frequency analytics (admin)',
    description:
      'How often each aggregator was selected as the serving provider for purchases, sorted by count descending.',
  })
  async getProviderSelectionStats() {
    const data = await this.opsService.getProviderSelectionStats();
    return { success: true, data };
  }

  @Post('providers/selection-stats/reset')
  @ApiOperation({ summary: 'Reset aggregator selection-frequency analytics (admin)' })
  async resetProviderSelectionStats() {
    this.opsService.resetProviderSelectionStats();
    return { success: true, message: 'Selection analytics reset' };
  }

  @Post('providers/routing')
  @ApiOperation({
    summary: 'Switch the aggregator serving one or more services (admin)',
    description:
      'Pass e.g. { "ELECTRICITY": "vtpass" } to route electricity through VTPass, or null to revert to priority-based selection.',
  })
  async updateRouting(@Body() dto: UpdateRoutingDto) {
    const patch: Partial<Record<(typeof ROUTABLE_SERVICE_VALUES)[number], string | null>> = {};
    for (const key of ROUTABLE_SERVICE_VALUES) {
      const value = dto[key];
      if (value === undefined) continue;
      if (value !== null && typeof value !== 'string') {
        throw new BadRequestException(`${key} must be an aggregator code or null`);
      }
      patch[key] = value ?? null;
    }
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('Provide at least one service to re-route');
    }
    const routing = await this.opsService.updateAggregatorRouting(patch);
    return { success: true, data: routing };
  }

  @Post('providers/:id')
  @ApiOperation({ summary: 'Update provider status/priority/default (admin)' })
  async updateProvider(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProviderDto) {
    const provider = await this.opsService.updateProvider(id, dto);
    return { success: true, data: provider };
  }

  // ---- Reports (§84, §85) ----

  @Get('reports/summary')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Aggregated transaction summary (admin, finance)' })
  async getSummary(@Query() query: ReportQueryDto) {
    const filters = this.parseFilters(query);
    const summary = await this.reportsService.getSummary(filters);
    return { success: true, data: summary };
  }

  @Get('reports/daily')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Daily transaction volume (last 90 days, admin, finance)' })
  async getDaily(@Query() query: ReportQueryDto) {
    const filters = this.parseFilters(query);
    const daily = await this.reportsService.getDailyVolume(filters);
    return { success: true, data: daily };
  }

  @Get('reports/providers')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Provider performance (admin, finance)' })
  async getProviderPerformance(@Query() query: ReportQueryDto) {
    const filters = this.parseFilters(query);
    const rows = await this.reportsService.getProviderPerformance(filters);
    return { success: true, data: rows };
  }

  @Get('reports/margin')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  @ApiOperation({
    summary: 'Realised margin per service from recorded price snapshots (admin)',
    description:
      'Revenue is what customers paid for settled sales; cost is the aggregator cost recorded at purchase time. Transactions priced before snapshots existed show up as unpriced.',
  })
  async getMargin(@Query() query: ReportQueryDto) {
    const filters = this.parseFilters(query);
    const data = await this.reportsService.getMargin(filters);
    return { success: true, data };
  }

  @Get('reports/transactions/export')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Export filtered transactions as CSV (admin, finance)' })
  async exportTransactions(@Query() query: ReportQueryDto, @Res({ passthrough: true }) res: Response) {
    const filters = this.parseFilters(query);
    const csv = await this.reportsService.exportTransactionsCsv(filters);
    return this.csvResponse(res, csv, `transactions-${new Date().toISOString().slice(0, 10)}.csv`);
  }

  @Get('reports/ledger/export')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Export ledger entries as CSV (admin, finance)' })
  async exportLedger(@Query() query: ReportQueryDto, @Res({ passthrough: true }) res: Response) {
    const filters = this.parseFilters(query);
    const csv = await this.reportsService.exportLedgerCsv(filters);
    return this.csvResponse(res, csv, `ledger-${new Date().toISOString().slice(0, 10)}.csv`);
  }

  private parseFilters(query: ReportQueryDto): ReportFilters {
    const filters: ReportFilters = {};
    if (query.from) {
      const d = new Date(query.from);
      if (Number.isNaN(d.getTime())) throw new BadRequestException('Invalid "from" date');
      filters.from = d;
    }
    if (query.to) {
      const d = new Date(query.to);
      if (Number.isNaN(d.getTime())) throw new BadRequestException('Invalid "to" date');
      d.setHours(23, 59, 59, 999);
      filters.to = d;
    }
    if (query.serviceType) filters.serviceType = query.serviceType;
    if (query.status) filters.status = query.status;
    return filters;
  }

  private csvResponse(res: Response, csv: string, filename: string): StreamableFile {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return new StreamableFile(Buffer.from(csv, 'utf-8'));
  }
}
