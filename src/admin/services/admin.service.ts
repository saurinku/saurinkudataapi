import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { UsersService } from '../../users/services/users.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { Wallet } from '../../wallets/entities/wallet.entity';
import { User } from '../../users/entities/user.entity';
import { UserSession } from '../../users/entities/user-session.entity';
import { RoleChange } from '../entities/role-change.entity';
import { TransactionStatus, UserRole } from '@vtu/types';
import { normalizeRoles, primaryRole, rolesOf } from '../../users/user-roles';

@Injectable()
export class AdminService {
  constructor(
    private readonly usersService: UsersService,
    private readonly transactionsService: TransactionsService,
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(RoleChange)
    private readonly roleChangeRepo: Repository<RoleChange>,
  ) {}

  async getDashboardStats() {
    const totalUsers = await this.usersService.count();
    const activeUsers = await this.usersService.countActive();
    const totalTransactions = await this.transactionsService.count();
    const successfulTransactions = await this.transactionsService.countByStatus(
      TransactionStatus.SUCCESS,
    );
    const failedTransactions = await this.transactionsService.countByStatus(
      TransactionStatus.FAILED,
    );
    const pendingTransactions = await this.transactionsService.countByStatus(
      TransactionStatus.PENDING,
    );

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayVolume = await this.transactionsService.sumTotalAmountSince(today);
    const todayTransactions = await this.transactionsService.countSince(today);

    const thisMonth = new Date();
    thisMonth.setDate(1);
    thisMonth.setHours(0, 0, 0, 0);
    const monthVolume = await this.transactionsService.sumTotalAmountSince(thisMonth);

    const walletAgg = await this.walletRepo
      .createQueryBuilder('w')
      .select('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(w."availableBalance"), 0)', 'available')
      .addSelect('COALESCE(SUM(w."ledgerBalance"), 0)', 'ledger')
      .getRawOne<{ count: string; available: string; ledger: string }>();

    return {
      users: {
        total: totalUsers,
        active: activeUsers,
      },
      wallets: {
        total: parseInt(walletAgg?.count ?? '0', 10),
        totalAvailableKobo: parseInt(walletAgg?.available ?? '0', 10),
        totalLedgerKobo: parseInt(walletAgg?.ledger ?? '0', 10),
      },
      transactions: {
        total: totalTransactions,
        successful: successfulTransactions,
        failed: failedTransactions,
        pending: pendingTransactions,
      },
      volume: {
        today: todayVolume,
        month: monthVolume,
      },
      today: {
        transactions: todayTransactions,
      },
    };
  }

  async getUsers(options: { page: number; limit: number; search?: string }) {
    return this.usersService.findAll(options);
  }

  async suspendUser(id: string) {
    await this.usersService.suspend(id);
  }

  async activateUser(id: string) {
    await this.usersService.activate(id);
  }

  async getUserRoles(id: string): Promise<UserRole[]> {
    const target = await this.usersService.findByIdOrFail(id);
    return rolesOf(target);
  }

  /**
   * Writes the role list, the single highest role, the history row and the
   * sign-out together. `users.role` always matches the strongest role so older
   * code keeps seeing the right thing.
   */
  async changeUserRoles(id: string, roles: UserRole[], changedByUserId: string) {
    const target = await this.usersService.findByIdOrFail(id);
    const previous = rolesOf(target);
    const next = normalizeRoles(roles);
    const unchanged =
      previous.length === next.length && previous.every((role) => next.includes(role));
    if (unchanged) return;

    const actor = await this.usersService.findByIdOrFail(changedByUserId);

    await this.roleChangeRepo.manager.transaction(async (manager) => {
      await manager.update(User, id, { roles: next, role: primaryRole(next) });
      // Reject every access token already issued to this user.
      await manager.increment(User, { id }, 'tokenVersion', 1);
      // Kill the refresh sessions too, so the user must sign in again.
      await manager
        .createQueryBuilder()
        .update(UserSession)
        .set({ revokedAt: new Date() })
        .where('"userId" = :id AND "revokedAt" IS NULL', { id })
        .execute();
      await manager.save(RoleChange, {
        targetUserId: target.id,
        targetEmail: target.email,
        changedByUserId: actor.id,
        changedByEmail: actor.email,
        previousRole: previous.join(','),
        newRole: next.join(','),
      });
    });
  }

  async getRoleHistory(id: string) {
    return this.roleChangeRepo.find({
      where: { targetUserId: id },
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  async getTransactions(options: {
    page: number;
    limit: number;
    status?: TransactionStatus;
    search?: string;
  }) {
    return this.transactionsService.findAll({
      ...options,
      userId: undefined, // Admin sees all
    });
  }
}
