import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager } from 'typeorm';
import { Wallet } from '../entities/wallet.entity';
import { LedgerEntry } from '../../ledger/entities/ledger-entry.entity';
import { User } from '../../users/entities/user.entity';
import { Currency, LedgerDirection, LedgerEntryType, WalletStatus } from '@vtu/types';
import {
  effectiveWalletTier,
  formatNaira,
  getTierLimit,
} from '../../common/compliance/cbn-wallet-limits';

@Injectable()
export class WalletsService {
  constructor(
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(LedgerEntry)
    private readonly _ledgerRepo: Repository<LedgerEntry>,
    private readonly dataSource: DataSource,
  ) {}

  async findByUserId(userId: string): Promise<Wallet | null> {
    return this.walletRepo.findOne({ where: { userId } });
  }

  async findByUserIdOrFail(userId: string): Promise<Wallet> {
    const wallet = await this.findByUserId(userId);
    if (!wallet) throw new NotFoundException('Wallet not found');
    return wallet;
  }

  async create(userId: string): Promise<Wallet> {
    const existing = await this.findByUserId(userId);
    if (existing) throw new ConflictException('Wallet already exists');
    const wallet = this.walletRepo.create({
      userId, currency: Currency.NGN, availableBalance: 0, ledgerBalance: 0, status: WalletStatus.ACTIVE,
    });
    return this.walletRepo.save(wallet);
  }

  async getBalance(userId: string): Promise<{ available: number; ledger: number; currency: Currency }> {
    const wallet = await this.findByUserIdOrFail(userId);
    return { available: wallet.availableBalance, ledger: wallet.ledgerBalance, currency: wallet.currency };
  }

  /** Coerce any wire format (number, numeric string, bigint) into a safe integer kobo amount. */
  private normalizeAmount(amount: unknown, field: 'debit' | 'credit'): number {
    const n = Number(amount);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
      throw new BadRequestException(`${field === 'debit' ? 'Debit' : 'Credit'} amount must be a positive whole number of kobo`);
    }
    if (n > Number.MAX_SAFE_INTEGER) {
      throw new BadRequestException('Amount exceeds the maximum supported value');
    }
    return n;
  }

  async debit(userId: string, amount: number, entryType: LedgerEntryType, reference: string, description: string, transactionId?: string): Promise<{ wallet: Wallet; ledgerEntry: LedgerEntry }> {
    const amountKobo = this.normalizeAmount(amount, 'debit');
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      const wallet = await qr.manager.createQueryBuilder(Wallet, 'wallet').setLock('pessimistic_write').where('wallet.userId = :userId', { userId }).getOne();
      if (!wallet) throw new NotFoundException('Wallet not found');
      if (wallet.status !== WalletStatus.ACTIVE) throw new BadRequestException('Wallet is not active');
      // CBN daily outflow limit for the customer's KYC tier.
      const user = await qr.manager.findOne(User, {
        where: { id: userId },
        select: ['id', 'kycTier', 'role', 'identityVerified'],
      });
      const tierLimit = getTierLimit(effectiveWalletTier(user ?? {}));
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const spendRow = await qr.manager
        .createQueryBuilder(LedgerEntry, 'entry')
        .select('COALESCE(SUM(entry.amount), 0)', 'total')
        .where('entry.walletId = :walletId', { walletId: wallet.id })
        .andWhere('entry.direction = :direction', { direction: LedgerDirection.DEBIT })
        .andWhere('entry.createdAt >= :startOfDay', { startOfDay })
        .andWhere('entry.type NOT IN (:...excludedTypes)', {
          excludedTypes: [
            LedgerEntryType.REVERSAL,
            LedgerEntryType.ADJUSTMENT,
            LedgerEntryType.REFUND,
          ],
        })
        .getRawOne<{ total: string }>();
      const spentToday = Number(spendRow?.total ?? 0);
      if (spentToday + amountKobo > tierLimit.dailyOutflowKobo) {
        throw new BadRequestException(
          `This spend would pass your Tier ${tierLimit.tier} daily limit of ${formatNaira(tierLimit.dailyOutflowKobo)}. Verify your BVN and NIN to raise your tier, or try again tomorrow.`,
        );
      }
      const currentBalance = Number(wallet.availableBalance);
      // Numeric comparison (bigint columns may hydrate as strings without the column transformer)
      if (!(currentBalance >= amountKobo)) {
        throw new BadRequestException('Insufficient wallet balance. Please fund your wallet and try again.');
      }
      const balanceBefore = currentBalance;
      const balanceAfter = balanceBefore - amountKobo;
      if (balanceAfter < 0) {
        // Belt-and-braces: never commit a negative balance (spec invariant #1)
        throw new BadRequestException('Insufficient wallet balance. Please fund your wallet and try again.');
      }
      wallet.availableBalance = balanceAfter;
      wallet.ledgerBalance = Number(wallet.ledgerBalance) - amountKobo;
      wallet.version += 1;
      await qr.manager.save(wallet);
      const ledgerEntry = qr.manager.create(LedgerEntry, { walletId: wallet.id, transactionId: transactionId || null, type: entryType, direction: LedgerDirection.DEBIT, amount: amountKobo, balanceBefore, balanceAfter, reference, description });
      await qr.manager.save(ledgerEntry);
      await qr.commitTransaction();
      return { wallet, ledgerEntry };
    } catch (error) {
      await qr.rollbackTransaction();
      throw error;
    } finally {
      await qr.release();
    }
  }

  async credit(
    userId: string,
    amount: number,
    entryType: LedgerEntryType,
    reference: string,
    description: string,
    transactionId?: string,
    maxBalanceKobo?: number | null,
  ): Promise<{ wallet: Wallet; ledgerEntry: LedgerEntry }> {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      const result = await this.creditWithManager(
        qr.manager,
        userId,
        amount,
        entryType,
        reference,
        description,
        transactionId,
        maxBalanceKobo,
      );
      await qr.commitTransaction();
      return result;
    } catch (error) {
      await qr.rollbackTransaction();
      throw error;
    } finally {
      await qr.release();
    }
  }

  /** Credit inside an existing database transaction (locks the wallet row). */
  async creditWithManager(
    manager: EntityManager,
    userId: string,
    amount: number,
    entryType: LedgerEntryType,
    reference: string,
    description: string,
    transactionId?: string,
    maxBalanceKobo?: number | null,
  ): Promise<{ wallet: Wallet; ledgerEntry: LedgerEntry }> {
    const amountKobo = this.normalizeAmount(amount, 'credit');
    const wallet = await manager
      .createQueryBuilder(Wallet, 'wallet')
      .setLock('pessimistic_write')
      .where('wallet.userId = :userId', { userId })
      .getOne();
    if (!wallet) throw new NotFoundException('Wallet not found');
    if (wallet.status !== WalletStatus.ACTIVE) throw new BadRequestException('Wallet is not active');
    const balanceBefore = Number(wallet.availableBalance);
    const balanceAfter = balanceBefore + amountKobo;
    if (
      maxBalanceKobo !== null &&
      maxBalanceKobo !== undefined &&
      balanceAfter > maxBalanceKobo
    ) {
      throw new BadRequestException(
        `This would pass your wallet limit of ${formatNaira(maxBalanceKobo)}.`,
      );
    }
    wallet.availableBalance = balanceAfter;
    wallet.ledgerBalance = Number(wallet.ledgerBalance) + amountKobo;
    wallet.version += 1;
    await manager.save(wallet);
    const ledgerEntry = manager.create(LedgerEntry, {
      walletId: wallet.id,
      transactionId: transactionId || null,
      type: entryType,
      direction: LedgerDirection.CREDIT,
      amount: amountKobo,
      balanceBefore,
      balanceAfter,
      reference,
      description,
    });
    await manager.save(ledgerEntry);
    return { wallet, ledgerEntry };
  }

  /**
   * Friendly pre-check before creating a transaction: gives a clear "fund your
   * wallet" error without opening a DB transaction. The authoritative check
   * still happens under lock inside debit().
   */
  async ensureSufficientBalance(userId: string, amount: number): Promise<void> {
    const amountKobo = this.normalizeAmount(amount, 'debit');
    const wallet = await this.findByUserId(userId);
    if (!wallet) throw new NotFoundException('Wallet not found');
    if (wallet.status !== WalletStatus.ACTIVE) {
      throw new BadRequestException('Your wallet is not active. Please contact support.');
    }
    if (Number(wallet.availableBalance) < amountKobo) {
      const shortfall = (amountKobo - Number(wallet.availableBalance)) / 100;
      throw new BadRequestException(
        `Insufficient wallet balance. You need ₦${shortfall.toLocaleString('en-NG', { minimumFractionDigits: 2 })} more. Please fund your wallet and try again.`,
      );
    }
  }

  async getLedger(userId: string, options: { page: number; limit: number }): Promise<{ entries: LedgerEntry[]; total: number }> {
    const wallet = await this.findByUserIdOrFail(userId);
    const { page, limit } = options;
    const [entries, total] = await this._ledgerRepo.findAndCount({ where: { walletId: wallet.id }, order: { createdAt: 'DESC' }, skip: (page - 1) * limit, take: limit });
    return { entries, total };
  }

  /** True when a ledger movement with this reference already exists (idempotent retries). */
  async ledgerReferenceExists(reference: string): Promise<boolean> {
    return (await this._ledgerRepo.count({ where: { reference } })) > 0;
  }
}
