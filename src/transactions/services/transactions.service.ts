import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Transaction } from '../entities/transaction.entity';
import { LedgerEntry } from '../../ledger/entities/ledger-entry.entity';
import { ServiceType, TransactionStatus, VALID_TRANSACTION_TRANSITIONS } from '@vtu/types';
import { generateTransactionReference } from '@vtu/utils';

@Injectable()
export class TransactionsService {
  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepo: Repository<Transaction>,
    @InjectRepository(LedgerEntry)
    private readonly ledgerRepo: Repository<LedgerEntry>,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async findById(id: string): Promise<Transaction | null> {
    return this.transactionRepo.findOne({ where: { id } });
  }

  async findByIdOrFail(id: string): Promise<Transaction> {
    const tx = await this.findById(id);
    if (!tx) throw new NotFoundException('Transaction not found');
    return tx;
  }

  async findByInternalReference(reference: string): Promise<Transaction | null> {
    return this.transactionRepo.findOne({ where: { internalReference: reference } });
  }

  /**
   * Everything a receipt needs: the transaction plus the wallet movement it
   * caused (debit/credit and the balance left afterwards).
   */
  async getReceipt(id: string): Promise<{
    transaction: Transaction;
    ledger: {
      direction: string;
      amount: number;
      balanceBefore: number;
      balanceAfter: number;
    } | null;
  }> {
    const transaction = await this.findByIdOrFail(id);
    const entry = await this.ledgerRepo.findOne({
      where: { transactionId: transaction.id },
      order: { createdAt: 'ASC' },
    });
    return {
      transaction,
      ledger: entry
        ? {
            direction: entry.direction,
            amount: entry.amount,
            balanceBefore: entry.balanceBefore,
            balanceAfter: entry.balanceAfter,
          }
        : null,
    };
  }

  async create(params: {
    userId: string;
    walletId: string;
    serviceType: ServiceType;
    amount: number;
    fee?: number;
    discount?: number;
    metadata?: Record<string, unknown>;
  }): Promise<Transaction> {
    const totalAmount = params.amount + (params.fee || 0) - (params.discount || 0);
    const transaction = this.transactionRepo.create({
      userId: params.userId,
      walletId: params.walletId,
      serviceType: params.serviceType,
      internalReference: generateTransactionReference(params.serviceType),
      amount: params.amount,
      fee: params.fee || 0,
      discount: params.discount || 0,
      totalAmount,
      status: TransactionStatus.PENDING,
      metadata: params.metadata || null,
    });
    return this.transactionRepo.save(transaction);
  }

  async updateStatus(
    id: string,
    newStatus: TransactionStatus,
    options?: {
      providerReference?: string;
      providerId?: string;
      failureReason?: string;
      responsePayload?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    },
  ): Promise<Transaction> {
    const transaction = await this.findByIdOrFail(id);
    const previousStatus = transaction.status;
    const allowed = VALID_TRANSACTION_TRANSITIONS[previousStatus];
    if (!allowed.includes(newStatus)) {
      throw new BadRequestException('Invalid status transition: ' + previousStatus + ' -> ' + newStatus);
    }
    transaction.status = newStatus;
    if (options?.providerReference) transaction.providerReference = options.providerReference;
    if (options?.providerId) transaction.providerId = options.providerId;
    if (options?.failureReason) transaction.failureReason = options.failureReason;
    if (options?.responsePayload) transaction.responsePayload = options.responsePayload;
    if (options?.metadata) transaction.metadata = { ...transaction.metadata, ...options.metadata };
    const terminalStatuses = [TransactionStatus.SUCCESS, TransactionStatus.FAILED, TransactionStatus.REFUNDED, TransactionStatus.REVERSED];
    if (terminalStatuses.includes(newStatus)) transaction.completedAt = new Date();
    const saved = await this.transactionRepo.save(transaction);

    // Domain event for notifications, audit, commissions, etc.
    this.eventEmitter.emit('transaction.updated', {
      transactionId: saved.id,
      userId: saved.userId,
      internalReference: saved.internalReference,
      serviceType: saved.serviceType,
      previousStatus,
      status: newStatus,
      amount: saved.amount,
    });

    return saved;
  }

  async findAll(options: {
    page: number;
    limit: number;
    userId?: string;
    status?: TransactionStatus;
    serviceType?: ServiceType;
    search?: string;
  }): Promise<{ transactions: Transaction[]; total: number }> {
    const { page, limit, userId, status, serviceType, search } = options;
    const qb = this.transactionRepo.createQueryBuilder('tx');
    if (userId) qb.andWhere('tx.userId = :userId', { userId });
    if (status) qb.andWhere('tx.status = :status', { status });
    if (serviceType) qb.andWhere('tx.serviceType = :serviceType', { serviceType });
    if (search) qb.andWhere('tx.internalReference ILIKE :search', { search: '%' + search + '%' });
    const [transactions, total] = await qb.orderBy('tx.createdAt', 'DESC').skip((page - 1) * limit).take(limit).getManyAndCount();
    return { transactions, total };
  }

  /**
   * Atomically moves an unresolved (UNKNOWN/PENDING/PROCESSING) transaction to
   * FAILED. Returns false if another process already resolved it — used by
   * reconciliation to guarantee a refund is credited at most once.
   */
  async failIfUnresolved(id: string, reason: string): Promise<boolean> {
    const tx = await this.findByIdOrFail(id);
    const result = await this.transactionRepo
      .createQueryBuilder()
      .update(Transaction)
      .set({ status: TransactionStatus.FAILED, failureReason: reason, completedAt: new Date() })
      .where('id = :id AND status IN (:...statuses)', {
        id,
        statuses: [TransactionStatus.UNKNOWN, TransactionStatus.PENDING, TransactionStatus.PROCESSING],
      })
      .execute();

    if ((result.affected ?? 0) > 0) {
      this.eventEmitter.emit('transaction.updated', {
        transactionId: id,
        userId: tx.userId,
        internalReference: tx.internalReference,
        serviceType: tx.serviceType,
        previousStatus: tx.status,
        status: TransactionStatus.FAILED,
        amount: Number(tx.amount),
      });
      return true;
    }
    return false;
  }

  async findUnresolved(): Promise<Transaction[]> {
    return this.transactionRepo.find({
      where: [{ status: TransactionStatus.UNKNOWN }, { status: TransactionStatus.PENDING }, { status: TransactionStatus.PROCESSING }],
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * Aggregate statistics for one user — powers the dashboard stat cards.
   */
  async getUserStats(userId: string) {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const base = this.transactionRepo
      .createQueryBuilder('tx')
      .where('tx.userId = :userId', { userId });

    const [totalCount, successCount, pendingCount, failedCount, monthCount, totalSpendResult] =
      await Promise.all([
        base.clone().getCount(),
        base
          .clone()
          .andWhere('tx.status = :status', { status: TransactionStatus.SUCCESS })
          .getCount(),
        base
          .clone()
          .andWhere('tx.status IN (:...statuses)', {
            statuses: [TransactionStatus.PENDING, TransactionStatus.PROCESSING],
          })
          .getCount(),
        base
          .clone()
          .andWhere('tx.status = :status', { status: TransactionStatus.FAILED })
          .getCount(),
        base
          .clone()
          .andWhere('tx.createdAt >= :startOfMonth', { startOfMonth })
          .getCount(),
        base
          .clone()
          .andWhere('tx.status = :status', { status: TransactionStatus.SUCCESS })
          .select('COALESCE(SUM(tx.totalAmount), 0)', 'total')
          .getRawOne<{ total: string }>()
          .then((r) => parseInt(r?.total ?? '0', 10)),
      ]);

    return {
      totalCount,
      successCount,
      pendingCount,
      failedCount,
      monthCount,
      totalSpendKobo: totalSpendResult,
    };
  }

  async count(): Promise<number> {
    return this.transactionRepo.count();
  }

  async countByStatus(status: TransactionStatus): Promise<number> {
    return this.transactionRepo.count({ where: { status } });
  }

  async countSince(date: Date): Promise<number> {
    return this.transactionRepo.createQueryBuilder('tx').where('tx.createdAt >= :date', { date }).getCount();
  }

  async sumTotalAmountSince(date: Date): Promise<number> {
    const result = await this.transactionRepo.createQueryBuilder('tx')
      .select('SUM(tx.totalAmount)', 'sum')
      .where('tx.createdAt >= :date', { date })
      .andWhere('tx.status = :status', { status: TransactionStatus.SUCCESS })
      .getRawOne();
    return parseInt(result?.sum || '0', 10);
  }
}
