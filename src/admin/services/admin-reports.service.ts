import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, MoreThanOrEqual } from 'typeorm';
import { Transaction } from '../../transactions/entities/transaction.entity';
import { User } from '../../users/entities/user.entity';
import { LedgerEntry } from '../../ledger/entities/ledger-entry.entity';
import { Payment } from '../../payments/entities/payment.entity';
import { PaymentStatus, ServiceType, TransactionStatus } from '@vtu/types';

const MONEY_MASK = (kobo: unknown): number => Number(kobo ?? 0) / 100;

export interface ReportFilters {
  from?: Date;
  to?: Date;
  serviceType?: ServiceType;
  status?: TransactionStatus;
}

/**
 * Admin reports (spec §84, §85): backend aggregations with filters and CSV
 * export — never loads full tables into the browser.
 */
@Injectable()
export class AdminReportsService {
  constructor(
    @InjectRepository(Transaction)
    private readonly txRepo: Repository<Transaction>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(LedgerEntry)
    private readonly ledgerRepo: Repository<LedgerEntry>,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
  ) {}

  /**
   * Platform revenue collected from the wallet funding fee, from settled
   * funding payments. Defaults to all time when no date filter is given.
   */
  async getFundingFees(filters: ReportFilters) {
    const qb = this.paymentRepo
      .createQueryBuilder('p')
      .where('p.status = :status', { status: PaymentStatus.COMPLETED })
      .andWhere("NULLIF(p.metadata->>'feeKobo', '') IS NOT NULL");
    if (filters.from) {
      qb.andWhere('COALESCE(p.verifiedAt, p.createdAt) >= :from', { from: filters.from });
    }
    if (filters.to) {
      qb.andWhere('COALESCE(p.verifiedAt, p.createdAt) <= :to', { to: filters.to });
    }
    const row = await qb
      .select("COALESCE(SUM((p.metadata->>'feeKobo')::bigint), 0)", 'totalFeeKobo')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'grossKobo')
      .addSelect(
        "COALESCE(SUM((p.metadata->>'creditedAmountKobo')::bigint), 0)",
        'creditedKobo',
      )
      .getRawOne<{
        totalFeeKobo: string;
        count: string;
        grossKobo: string;
        creditedKobo: string;
      }>();
    return {
      totalKobo: Number(row?.totalFeeKobo ?? 0),
      count: Number(row?.count ?? 0),
      grossKobo: Number(row?.grossKobo ?? 0),
      creditedKobo: Number(row?.creditedKobo ?? 0),
    };
  }

  async getSummary(filters: ReportFilters) {
    const qb = this.txRepo.createQueryBuilder('tx');
    this.applyFilters(qb, filters);

    const rows = await qb
      .select('tx.serviceType', 'serviceType')
      .addSelect('tx.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(tx.totalAmount), 0)', 'volume')
      .groupBy('tx.serviceType')
      .addGroupBy('tx.status')
      .getRawMany<{ serviceType: string; status: string; count: string; volume: string }>();

    const byService: Record<string, { count: number; volume: number; successful: number; failed: number; successRate: number | null }> = {};
    for (const row of rows) {
      const s = (byService[row.serviceType] ??= { count: 0, volume: 0, successful: 0, failed: 0, successRate: null });
      const count = Number(row.count);
      s.count += count;
      s.volume += Number(row.volume);
      if (row.status === TransactionStatus.SUCCESS) s.successful += count;
      if (row.status === TransactionStatus.FAILED) s.failed += count;
    }
    for (const s of Object.values(byService)) {
      const decided = s.successful + s.failed;
      s.successRate = decided === 0 ? null : Math.round((s.successful / decided) * 1000) / 10;
    }

    const refundQb = this.ledgerRepo.createQueryBuilder('le');
    refundQb.select('COALESCE(SUM(le.amount), 0)', 'total').where('le.type = :type', { type: 'REFUND' });
    if (filters.from) refundQb.andWhere('le.createdAt >= :from', { from: filters.from });
    if (filters.to) refundQb.andWhere('le.createdAt <= :to', { to: filters.to });
    const refundRow = await refundQb.getRawOne<{ total: string }>();

    const [totalUsers, newUsers, fundingFees] = await Promise.all([
      this.userRepo.count(),
      this.userRepo.count({ where: filters.from ? { createdAt: MoreThanOrEqual(filters.from) } : {} }),
      this.getFundingFees({ from: filters.from, to: filters.to }),
    ]);

    return {
      byService: Object.entries(byService).map(([serviceType, s]) => ({ serviceType, ...s })),
      refunds: Number(refundRow?.total ?? 0),
      fundingFees,
      users: { total: totalUsers, new: newUsers },
    };
  }

  async getDailyVolume(filters: ReportFilters) {
    const qb = this.txRepo.createQueryBuilder('tx');
    this.applyFilters(qb, filters);
    const rows = await qb
      .select("DATE_TRUNC('day', tx.createdAt)", 'day')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(tx.totalAmount), 0)', 'volume')
      .addSelect(`COUNT(*) FILTER (WHERE tx.status = '${TransactionStatus.SUCCESS}')`, 'successful')
      .addSelect(`COUNT(*) FILTER (WHERE tx.status = '${TransactionStatus.FAILED}')`, 'failed')
      .groupBy("DATE_TRUNC('day', tx.createdAt)")
      .orderBy("DATE_TRUNC('day', tx.createdAt)", 'DESC')
      .limit(90)
      .getRawMany<{ day: string; count: string; volume: string; successful: string; failed: string }>();

    return rows.map((r) => ({
      day: r.day,
      count: Number(r.count),
      volume: Number(r.volume),
      successful: Number(r.successful),
      failed: Number(r.failed),
    }));
  }

  async getProviderPerformance(filters: ReportFilters) {
    const qb = this.txRepo.createQueryBuilder('tx');
    this.applyFilters(qb, filters);
    const rows = await qb
      .select('COALESCE(tx.providerId, \'unassigned\')', 'providerId')
      .addSelect('COUNT(*)', 'count')
      .addSelect(`COUNT(*) FILTER (WHERE tx.status = '${TransactionStatus.SUCCESS}')`, 'successful')
      .addSelect(`COUNT(*) FILTER (WHERE tx.status = '${TransactionStatus.FAILED}')`, 'failed')
      .groupBy('COALESCE(tx.providerId, \'unassigned\')')
      .getRawMany<{ providerId: string; count: string; successful: string; failed: string }>();

    return rows.map((r) => {
      const decided = Number(r.successful) + Number(r.failed);
      return {
        providerId: r.providerId,
        count: Number(r.count),
        successful: Number(r.successful),
        failed: Number(r.failed),
        successRate: decided === 0 ? null : Math.round((Number(r.successful) / decided) * 1000) / 10,
      };
    });
  }

  /**
   * Realised margin per service, from the price snapshot recorded when each
   * purchase was priced (metadata.pricing). Every row is a SUCCESS transaction:
   * failed purchases are refunded and contribute no revenue.
   */
  async getMargin(filters: ReportFilters) {
    const qb = this.txRepo.createQueryBuilder('tx');
    // Margin is only meaningful for settled sales, whatever status filter was
    // passed to the report.
    this.applyFilters(qb, { ...filters, status: undefined });
    // Margin is only counted where a snapshot exists: a legacy row without a
    // recorded cost has an unknown cost, not a zero one, so it is reported as
    // unpriced revenue instead of inflating margin to 100%.
    const priced = `tx.metadata->'pricing'->>'costPrice' IS NOT NULL`;
    const rows = await qb
      .select('tx.serviceType', 'serviceType')
      .addSelect('COUNT(*)', 'transactions')
      .addSelect(`COUNT(*) FILTER (WHERE ${priced})`, 'priced')
      .addSelect(
        `COALESCE(SUM(tx.totalAmount) FILTER (WHERE ${priced}), 0)`,
        'revenue',
      )
      .addSelect(
        `COALESCE(SUM(tx.totalAmount) FILTER (WHERE NOT (${priced})), 0)`,
        'unpricedRevenue',
      )
      .addSelect(`COALESCE(SUM((tx.metadata->'pricing'->>'costPrice')::bigint), 0)`, 'cost')
      .andWhere('tx.status = :status', { status: TransactionStatus.SUCCESS })
      .groupBy('tx.serviceType')
      .getRawMany<{
        serviceType: string;
        transactions: string;
        priced: string;
        revenue: string;
        unpricedRevenue: string;
        cost: string;
      }>();

    const byService = rows.map((r) => {
      const revenue = Number(r.revenue);
      const cost = Number(r.cost);
      const pricedTransactions = Number(r.priced);
      return {
        serviceType: r.serviceType,
        transactions: Number(r.transactions),
        pricedTransactions,
        unpricedTransactions: Number(r.transactions) - pricedTransactions,
        revenue,
        unpricedRevenue: Number(r.unpricedRevenue),
        cost,
        margin: revenue - cost,
        marginPercent:
          revenue === 0 ? null : Math.round(((revenue - cost) / revenue) * 1000) / 10,
      };
    });

    const revenue = byService.reduce((sum, s) => sum + s.revenue, 0);
    const cost = byService.reduce((sum, s) => sum + s.cost, 0);
    return {
      byService,
      totals: {
        revenue,
        cost,
        margin: revenue - cost,
        marginPercent:
          revenue === 0 ? null : Math.round(((revenue - cost) / revenue) * 1000) / 10,
        pricedTransactions: byService.reduce((sum, s) => sum + s.pricedTransactions, 0),
        unpricedRevenue: byService.reduce((sum, s) => sum + s.unpricedRevenue, 0),
      },
    };
  }

  async exportTransactionsCsv(filters: ReportFilters): Promise<string> {
    const qb = this.txRepo
      .createQueryBuilder('tx')
      .leftJoin(User, 'u', 'u.id = tx.userId')
      .select([
        'tx.internalReference AS reference',
        'tx.serviceType AS service',
        'tx.status AS status',
        'tx.amount AS amount',
        'tx.fee AS fee',
        'tx.totalAmount AS total',
        'tx.internalReference',
        'tx.createdAt AS "createdAt"',
        'tx.completedAt AS "completedAt"',
        'tx.failureReason AS "failureReason"',
        'u.email AS "userEmail"',
      ])
      .orderBy('tx.createdAt', 'DESC')
      .limit(10000);

    this.applyFilters(qb, filters);
    const rows = await qb.getRawMany<Record<string, unknown>>();

    const header = ['Reference', 'Service', 'Status', 'Amount (NGN)', 'Fee (NGN)', 'Total (NGN)', 'User', 'Created At', 'Completed At', 'Failure Reason'];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r['reference'],
          r['service'],
          r['status'],
          MONEY_MASK(r['amount']).toFixed(2),
          MONEY_MASK(r['fee']).toFixed(2),
          MONEY_MASK(r['total']).toFixed(2),
          r['userEmail'],
          r['createdAt'] ? new Date(r['createdAt'] as string).toISOString() : '',
          r['completedAt'] ? new Date(r['completedAt'] as string).toISOString() : '',
          r['failureReason'],
        ]
          .map(csvEscape)
          .join(','),
      );
    }
    return lines.join('\n');
  }

  async exportLedgerCsv(filters: ReportFilters): Promise<string> {
    const qb = this.ledgerRepo
      .createQueryBuilder('le')
      .orderBy('le.createdAt', 'DESC')
      .limit(10000);
    if (filters.from) qb.andWhere('le.createdAt >= :from', { from: filters.from });
    if (filters.to) qb.andWhere('le.createdAt <= :to', { to: filters.to });

    const rows = await qb.getRawMany<{
      createdAt: Date;
      type: string;
      direction: string;
      amount: string;
      balanceBefore: string;
      balanceAfter: string;
      reference: string;
      description: string;
    }>();

    const header = ['Created At', 'Type', 'Direction', 'Amount (NGN)', 'Balance Before (NGN)', 'Balance After (NGN)', 'Reference', 'Description'];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          new Date(r.createdAt).toISOString(),
          r.type,
          r.direction,
          MONEY_MASK(r.amount).toFixed(2),
          MONEY_MASK(r.balanceBefore).toFixed(2),
          MONEY_MASK(r.balanceAfter).toFixed(2),
          r.reference,
          r.description,
        ]
          .map(csvEscape)
          .join(','),
      );
    }
    return lines.join('\n');
  }

  private applyFilters(
    qb: import('typeorm').SelectQueryBuilder<Transaction>,
    filters: ReportFilters,
  ): void {
    if (filters.from) qb.andWhere('tx.createdAt >= :from', { from: filters.from });
    if (filters.to) qb.andWhere('tx.createdAt <= :to', { to: filters.to });
    if (filters.serviceType) qb.andWhere('tx.serviceType = :serviceType', { serviceType: filters.serviceType });
    if (filters.status) qb.andWhere('tx.status = :status', { status: filters.status });
  }
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Stop spreadsheet formula injection (=, +, -, @ at the start of a cell).
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
