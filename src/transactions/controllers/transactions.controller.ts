import { Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { TransactionsService } from '../services/transactions.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { parsePagination } from '../../common/utils/pagination';
import { TransactionStatus, ServiceType, UserRole } from '@vtu/types';
import { RolesGuard } from '../../common/guards/roles.guard';

@ApiTags('Transactions')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('transactions')
export class TransactionsController {
  constructor(private readonly transactionsService: TransactionsService) {}

  @Get('stats')
  @ApiOperation({ summary: 'Get transaction statistics for the current user' })
  async stats(@CurrentUser('id') userId: string) {
    const data = await this.transactionsService.getUserStats(userId);
    return { success: true, data };
  }

  @Get()
  @ApiOperation({ summary: 'Get user transactions' })
  async findAll(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @Query('status') status?: TransactionStatus,
    @Query('serviceType') serviceType?: ServiceType,
    @Query('search') search?: string,
  ) {
    const { page: safePage, limit: safeLimit } = parsePagination(page, limit);
    const isAdmin = [UserRole.ADMIN, UserRole.SUPER_ADMIN].includes(role);
    const result = await this.transactionsService.findAll({
      page: safePage,
      limit: safeLimit,
      userId: isAdmin ? undefined : userId,
      status: status as TransactionStatus | undefined,
      serviceType: serviceType as ServiceType | undefined,
      search,
    });
    return {
      success: true,
      data: result.transactions,
      meta: {
        total: result.total,
        page: safePage,
        limit: safeLimit,
        hasNext: result.total > safePage * safeLimit,
      },
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get transaction by ID' })
  async findOne(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string, @CurrentUser('role') role: UserRole) {
    const tx = await this.transactionsService.findByIdOrFail(id);
    const isAdmin = [UserRole.ADMIN, UserRole.SUPER_ADMIN].includes(role);
    if (!isAdmin && tx.userId !== userId) {
      return { success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } };
    }
    return { success: true, data: tx };
  }

  @Get(':id/receipt')
  @ApiOperation({ summary: 'Get a shareable receipt for a transaction' })
  async receipt(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const { transaction, ledger } = await this.transactionsService.getReceipt(id);
    const isAdmin = [UserRole.ADMIN, UserRole.SUPER_ADMIN].includes(role);
    if (!isAdmin && transaction.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }
    return { success: true, data: { ...transaction, ledger } };
  }

  @Get('reference/:reference')
  @ApiOperation({ summary: 'Get transaction by internal reference' })
  async findByReference(
    @Param('reference') reference: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const tx = await this.transactionsService.findByInternalReference(reference);
    if (!tx) return { success: false, error: { code: 'NOT_FOUND', message: 'Transaction not found' } };
    const isAdmin = [UserRole.ADMIN, UserRole.SUPER_ADMIN].includes(role);
    if (!isAdmin && tx.userId !== userId) {
      return { success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } };
    }
    return { success: true, data: tx };
  }
}
