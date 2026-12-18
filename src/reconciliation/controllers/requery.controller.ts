import { Controller, Post, Param, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { ReconciliationService } from '../services/reconciliation.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '@vtu/types';
import { rolesOf } from '../../users/user-roles';

@ApiTags('Transactions')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('transactions')
export class RequeryController {
  constructor(
    private readonly reconciliationService: ReconciliationService,
    private readonly transactionsService: TransactionsService,
  ) {}

  @Post(':id/requery')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Requery a pending/unknown transaction against the provider' })
  async requery(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: { id: string; role: UserRole; roles?: UserRole[] },
  ) {
    const tx = await this.transactionsService.findByIdOrFail(id);
    const userId = actor.id;
    const isAdmin = rolesOf(actor).some((role) =>
      [UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE].includes(role),
    );
    if (!isAdmin && tx.userId !== userId) {
      return { success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } };
    }

    const action = await this.reconciliationService.reconcileOne(id);
    return { success: true, data: { action } };
  }
}
