import { Controller, Get, Post, Param, Query, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { ReconciliationService } from '../services/reconciliation.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ReconciliationRecord } from '../entities/reconciliation-record.entity';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { UserRole } from '@vtu/types';
import { parsePagination } from '../../common/utils/pagination';

@ApiTags('Reconciliation')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
@Controller('admin/reconciliation')
export class ReconciliationController {
  constructor(
    private readonly reconciliationService: ReconciliationService,
    @InjectRepository(ReconciliationRecord)
    private readonly recordRepo: Repository<ReconciliationRecord>,
  ) {}

  @Get('unresolved')
  @ApiOperation({ summary: 'List unresolved transactions awaiting reconciliation (admin)' })
  async listUnresolved() {
    const txs = await this.reconciliationService.listUnresolved();
    return { success: true, data: txs };
  }

  @Post('run')
  @ApiOperation({ summary: 'Trigger a reconciliation sweep now (admin)' })
  async runSweep() {
    const result = await this.reconciliationService.reconcilePendingTransactions();
    return { success: true, data: result };
  }

  @Post('transactions/:id/reconcile')
  @ApiOperation({ summary: 'Reconcile a single transaction now (admin)' })
  async reconcileOne(@Param('id', ParseUUIDPipe) id: string) {
    const action = await this.reconciliationService.reconcileOne(id);
    return { success: true, data: { action } };
  }

  @Get('records')
  @ApiOperation({ summary: 'List reconciliation records (admin)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async listRecords(@Query('page') page: number = 1, @Query('limit') limit: number = 20) {
    const { page: safePage, limit: safeLimit } = parsePagination(page, limit);
    const [records, total] = await this.recordRepo.findAndCount({
      order: { createdAt: 'DESC' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
    });
    return { success: true, data: records, meta: { total, page: safePage } };
  }
}
