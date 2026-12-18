import {
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { UserRole } from '@vtu/types';
import { SupportService } from '../services/support.service';
import { ReconciliationService } from '../../reconciliation/services/reconciliation.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

/**
 * Transaction detail and a single recheck for support staff. They cannot open
 * the admin pages, so they read the provider reply here instead.
 */
@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.SUPPORT, UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/support/transactions')
export class AdminSupportTransactionsController {
  constructor(
    private readonly supportService: SupportService,
    private readonly reconciliationService: ReconciliationService,
  ) {}

  @Get(':id')
  @ApiOperation({ summary: 'Read one transaction for support (support)' })
  async detail(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.supportService.getTransactionDetail(id) };
  }

  @Post(':id/reconcile')
  @ApiOperation({ summary: 'Ask the provider again about one transaction (support)' })
  async reconcile(@Param('id', ParseUUIDPipe) id: string) {
    try {
      const action = await this.reconciliationService.reconcileOne(id);
      return { success: true, data: { action, transaction: await this.supportService.getTransactionDetail(id) } };
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Could not check this transaction',
      );
    }
  }
}
