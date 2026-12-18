import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ReferralAward, ReferralTrigger } from '../entities/referral-award.entity';
import {
  ReferralCommission,
  ReferralCommissionStatus,
} from '../entities/referral-commission.entity';
import {
  COMMISSIONABLE_SERVICES,
  ReferralCommissionDuration,
  ReferralCommissionSettings,
  ReferralSettings,
  SettingsService,
} from '../../settings/services/settings.service';
import { WalletsService } from '../../wallets/services/wallets.service';
import { NotificationsService } from '../../notifications/services/notifications.service';
import { UsersService } from '../../users/services/users.service';
import { Transaction } from '../../transactions/entities/transaction.entity';
import { User } from '../../users/entities/user.entity';
import { LedgerEntryType, ServiceType, TransactionStatus } from '@vtu/types';
import { effectiveWalletTier, getTierLimit } from '../../common/compliance/cbn-wallet-limits';

type ReferralSettingsPatch = Partial<Omit<ReferralSettings, 'commission'>> & {
  commission?: Partial<ReferralCommissionSettings>;
};

interface CommissionEventPayload {
  transactionId: string;
  userId: string;
  previousStatus: string;
  status: string;
  amount: number;
}

@Injectable()
export class ReferralsService {
  private readonly logger = new Logger(ReferralsService.name);

  constructor(
    @InjectRepository(ReferralAward)
    private readonly awardRepo: Repository<ReferralAward>,
    @InjectRepository(ReferralCommission)
    private readonly commissionRepo: Repository<ReferralCommission>,
    @InjectRepository(Transaction)
    private readonly transactionRepo: Repository<Transaction>,
    private readonly settingsService: SettingsService,
    private readonly walletsService: WalletsService,
    private readonly notificationsService: NotificationsService,
    private readonly usersService: UsersService,
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService,
  ) {}

  /** Sign-up trigger — fires after a referred user verifies their email. */
  @OnEvent('user.verified')
  async handleUserVerified(payload: { userId: string }) {
    const user = await this.usersService.findById(payload.userId);
    if (!user?.referredByUserId) return; // not referred — nothing to award
    if (!user.emailVerified) return; // the bonus waits for a verified account
    await this.processAward(payload.userId, ReferralTrigger.REGISTRATION);
  }

  /** Purchase trigger — first-purchase bonus and ongoing commission. */
  @OnEvent('transaction.updated')
  async handleTransactionUpdated(payload: CommissionEventPayload) {
    if (payload.status === TransactionStatus.SUCCESS) {
      await this.processAward(payload.userId, ReferralTrigger.FIRST_PURCHASE, payload.amount);
      await this.processCommission(payload.transactionId);
    }
    if (
      payload.status === TransactionStatus.REFUNDED ||
      payload.status === TransactionStatus.REVERSED
    ) {
      await this.reverseCommission(payload.transactionId);
    }
  }

  /** Referral snapshot for the logged-in user's referral page. */
  async getStats(userId: string) {
    const settings = await this.settingsService.getReferralSettings();
    const [referredCount, bonusTotal, commissionTotal, awards, commissions, referredUsers, user] =
      await Promise.all([
        this.usersService.countReferredBy(userId),
        this.awardRepo
          .createQueryBuilder('award')
          .select('COALESCE(SUM(award.amount), 0)', 'total')
          .where('award.referrerId = :userId', { userId })
          .getRawOne<{ total: string }>()
          .then((r) => Number(r?.total ?? 0)),
        this.commissionRepo
          .createQueryBuilder('commission')
          .select('COALESCE(SUM(commission.amountKobo), 0)', 'total')
          .where('commission.referrerId = :userId', { userId })
          .andWhere('commission.status = :status', { status: ReferralCommissionStatus.CREDITED })
          .getRawOne<{ total: string }>()
          .then((r) => Number(r?.total ?? 0)),
        this.awardRepo.find({
          where: { referrerId: userId },
          order: { createdAt: 'DESC' },
          take: 20,
        }),
        this.commissionRepo.find({
          where: { referrerId: userId },
          order: { createdAt: 'DESC' },
          take: 20,
        }),
        this.usersService.findReferredUsers(userId),
        this.usersService.findByIdOrFail(userId),
      ]);

    const handle = user.username ?? user.referralCode;
    const frontendUrl = (this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001').replace(
      /\/$/,
      '',
    );

    // Customers see what they earned and which services count. They do not see
    // the margin, the rate or the minimum margin: that would expose our pricing.
    const activeServices = Object.entries(settings.commission.services)
      .filter(([, rate]) => rate > 0)
      .map(([service]) => service);

    return {
      username: handle,
      referralCode: user.referralCode,
      referralLink: handle ? `${frontendUrl}/register?ref=${encodeURIComponent(handle)}` : null,
      referredUsers,
      referredCount,
      totalEarnedKobo: bonusTotal + commissionTotal,
      totalBonusKobo: bonusTotal,
      totalCommissionKobo: commissionTotal,
      recentAwards: awards,
      recentCommissions: commissions.map((c) => ({
        id: c.id,
        serviceType: c.serviceType,
        amountKobo: c.amountKobo,
        status: c.status,
        creditedAt: c.creditedAt,
        createdAt: c.createdAt,
      })),
      commissionProgram: {
        enabled: settings.commission.enabled,
        duration: settings.commission.duration,
        endDate: settings.commission.endDate,
        services: activeServices,
        monthlyCapKobo: settings.commission.monthlyCapKobo,
      },
    };
  }

  /**
   * Award engine for fixed bonuses. Called from email verification and purchase
   * events; every guard is idempotent so duplicate events can never double-pay
   * (spec §127 invariant 5/6 applied to bonuses).
   */
  async processAward(refereeId: string, trigger: ReferralTrigger, purchaseAmountKobo = 0): Promise<void> {
    try {
      const settings = await this.settingsService.getReferralSettings();
      if (!settings.enabled) return;
      if (settings.trigger !== trigger) return;
      if (
        trigger === ReferralTrigger.FIRST_PURCHASE &&
        purchaseAmountKobo < settings.minPurchaseAmountKobo
      ) {
        return;
      }

      const referee = await this.usersService.findByIdOrFail(refereeId);
      if (!referee.referredByUserId) return; // Referred by nobody — nothing to pay
      const referrerId = referee.referredByUserId;
      if (referrerId === refereeId) return; // Never pay a self-referral
      const referrer = await this.usersService.findById(referrerId);
      if (!referrer) return;
      const referrerLimit = getTierLimit(effectiveWalletTier(referrer)).maxBalanceKobo;
      const refereeLimit = getTierLimit(effectiveWalletTier(referee)).maxBalanceKobo;

      // Hard idempotency: unique (refereeId, trigger) — insert wins, others no-op.
      const insertResult = await this.awardRepo
        .createQueryBuilder()
        .insert()
        .into(ReferralAward)
        .values({
          referrerId,
          refereeId,
          trigger,
          amount: settings.referrerBonusKobo,
          reference: `REF-AWARD-${refereeId.slice(0, 8)}-${trigger}`,
          creditedAt: null,
        })
        .orIgnore()
        .execute();

      if ((insertResult.identifiers?.length ?? 0) === 0) {
        return; // Already awarded — nothing to do.
      }

      // Pay the referrer (ledger-backed, immutable audit trail).
      await this.walletsService.credit(
        referrerId,
        settings.referrerBonusKobo,
        LedgerEntryType.BONUS,
        `REF-BONUS-${refereeId.slice(0, 8)}-${trigger}`,
        `Referral bonus: ${trigger === ReferralTrigger.REGISTRATION ? 'verified sign-up' : 'referred user made their first purchase'}`,
        undefined,
        referrerLimit,
      );

      // Optional welcome bonus for the new user.
      if (settings.refereeBonusKobo > 0) {
        await this.walletsService.credit(
          refereeId,
          settings.refereeBonusKobo,
          LedgerEntryType.BONUS,
          `REF-WELCOME-${refereeId.slice(0, 8)}-${trigger}`,
          'Referral welcome bonus',
          undefined,
          refereeLimit,
        );
      }

      await this.awardRepo.update(
        { referrerId, refereeId, trigger },
        { creditedAt: new Date() },
      );

      // Notify both parties (best-effort).
      await this.notificationsService.create({
        userId: referrerId,
        event: 'REFERRAL_BONUS',
        title: 'Referral bonus received 🎉',
        body: `You earned ${this.formatNaira(settings.referrerBonusKobo)} because someone you referred ${
          trigger === ReferralTrigger.REGISTRATION ? 'verified their account' : 'made their first purchase'
        }.`,
        metadata: { refereeId, trigger },
      });
      if (settings.refereeBonusKobo > 0) {
        await this.notificationsService.create({
          userId: refereeId,
          event: 'REFERRAL_BONUS',
          title: 'Welcome bonus received 🎉',
          body: `A welcome bonus of ${this.formatNaira(settings.refereeBonusKobo)} has been added to your wallet.`,
          metadata: { referrerId, trigger },
        });
      }
    } catch (error) {
      // Never break the purchase/registration flow because of a bonus failure.
      this.logger.error(`Referral award failed for ${refereeId} (${trigger})`, error);
    }
  }

  /**
   * Commission engine. Pays a percentage of the realised margin on every
   * successful purchase by a referred user while the programme is open.
   * The unique transactionId and ledger reference make retries safe.
   */
  async processCommission(transactionId: string): Promise<void> {
    try {
      const settings = await this.settingsService.getReferralSettings();
      const commissionSettings = settings.commission;
      if (!this.isCommissionWindowOpen(commissionSettings)) return;

      const transaction = await this.transactionRepo.findOne({ where: { id: transactionId } });
      if (!transaction || transaction.status !== TransactionStatus.SUCCESS) return;

      const rateBasisPoints = Math.round(
        (commissionSettings.services[transaction.serviceType] ?? 0) * 100,
      );
      if (rateBasisPoints <= 0) return;

      const margin = this.readMargin(transaction);
      if (margin === null || margin <= 0) return;
      if (margin < commissionSettings.minMarginKobo) return;

      const referee = await this.usersService.findById(transaction.userId);
      if (!referee?.referredByUserId) return;
      const referrerId = referee.referredByUserId;
      if (referrerId === transaction.userId) return;

      let commissionAmount = Math.floor((margin * rateBasisPoints) / 10000);
      if (commissionAmount <= 0) return;

      const reference = `REF-COMM-${transaction.id}`;

      // Serialise the monthly cap check and insert per referrer so concurrent
      // purchases cannot go over the cap.
      const qr = this.dataSource.createQueryRunner();
      await qr.connect();
      await qr.startTransaction();
      let inserted = false;
      try {
        await qr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [referrerId]);

        if (commissionSettings.monthlyCapKobo > 0) {
          const spent = await qr.manager
            .createQueryBuilder(ReferralCommission, 'commission')
            .select('COALESCE(SUM(commission.amountKobo), 0)', 'total')
            .where('commission.referrerId = :referrerId', { referrerId })
            .andWhere('commission.createdAt >= :start', { start: startOfMonth() })
            .andWhere('commission.status IN (:...statuses)', {
              statuses: [
                ReferralCommissionStatus.PENDING,
                ReferralCommissionStatus.CREDITED,
                ReferralCommissionStatus.REVERSAL_PENDING,
              ],
            })
            .getRawOne<{ total: string }>();
          const remaining = commissionSettings.monthlyCapKobo - Number(spent?.total ?? 0);
          if (remaining <= 0) {
            await qr.commitTransaction();
            return;
          }
          commissionAmount = Math.min(commissionAmount, remaining);
        }

        const insertResult = await qr.manager
          .createQueryBuilder()
          .insert()
          .into(ReferralCommission)
          .values({
            referrerId,
            refereeId: transaction.userId,
            transactionId: transaction.id,
            serviceType: transaction.serviceType,
            purchaseAmountKobo: transaction.totalAmount,
            marginKobo: margin,
            rateBasisPoints,
            amountKobo: commissionAmount,
            status: ReferralCommissionStatus.PENDING,
            reference,
            creditedAt: null,
            reversedAt: null,
            reversalError: null,
          })
          .orIgnore()
          .execute();
        inserted = (insertResult.identifiers?.length ?? 0) > 0;
        await qr.commitTransaction();
      } catch (error) {
        await qr.rollbackTransaction();
        throw error;
      } finally {
        await qr.release();
      }

      if (!inserted) return;

      await this.creditCommission(referrerId, commissionAmount, reference, transaction);
      await this.markCommissionCredited(transaction.id);

      // The purchase may have been refunded while the wallet credit was in
      // flight. Re-read it and take the money back instead of paying a refunded sale.
      const current = await this.transactionRepo.findOne({
        where: { id: transaction.id },
      });
      if (!current || current.status !== TransactionStatus.SUCCESS) {
        await this.reverseCommission(transaction.id);
        return;
      }

      await this.notificationsService.create({
        userId: referrerId,
        event: 'REFERRAL_COMMISSION',
        title: 'Referral commission received 🎉',
        body: `You earned ${this.formatNaira(commissionAmount)} from a ${this.serviceLabel(transaction.serviceType)} purchase by someone you referred.`,
        metadata: { transactionId: transaction.id, amountKobo: commissionAmount },
      });
    } catch (error) {
      this.logger.error(`Referral commission failed for transaction ${transactionId}`, error);
    }
  }

  /** Take a commission back when its purchase is refunded. */
  async reverseCommission(transactionId: string): Promise<void> {
    try {
      const commission = await this.commissionRepo.findOne({ where: { transactionId } });
      if (!commission) return;
      if (commission.status === ReferralCommissionStatus.REVERSED) return;

      const reversalReference = `REF-COMM-REV-${transactionId}`;

      // A pending credit that never reached the wallet is simply cancelled.
      // If it did reach the wallet (status update failed), reverse it normally.
      if (commission.status === ReferralCommissionStatus.PENDING) {
        const credited = await this.walletsService.ledgerReferenceExists(commission.reference);
        if (!credited) {
          await this.commissionRepo.update(commission.id, {
            status: ReferralCommissionStatus.REVERSED,
            reversedAt: new Date(),
            reversalError: 'Cancelled before credit',
          });
          return;
        }
      }

      try {
        if (!(await this.walletsService.ledgerReferenceExists(reversalReference))) {
          await this.walletsService.debit(
            commission.referrerId,
            commission.amountKobo,
            LedgerEntryType.REVERSAL,
            reversalReference,
            'Referral commission reversed: the purchase was refunded',
            transactionId,
          );
        }
        await this.commissionRepo.update(commission.id, {
          status: ReferralCommissionStatus.REVERSED,
          reversedAt: new Date(),
          reversalError: null,
        });
        await this.notificationsService.create({
          userId: commission.referrerId,
          event: 'REFERRAL_COMMISSION_REVERSED',
          title: 'Referral commission reversed',
          body: `A purchase by someone you referred was refunded, so ${this.formatNaira(commission.amountKobo)} was taken back from your wallet.`,
          metadata: { transactionId, amountKobo: commission.amountKobo },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.commissionRepo.update(commission.id, {
          status: ReferralCommissionStatus.REVERSAL_PENDING,
          reversalError: message,
        });
        this.logger.warn(
          `Commission reversal pending for ${transactionId}: ${message}`,
        );
      }
    } catch (error) {
      this.logger.error(`Referral commission reversal failed for ${transactionId}`, error);
    }
  }

  /** Admin view: commission totals and recent rows. */
  async getAdminCommissions(options: {
    page: number;
    limit: number;
    status?: ReferralCommissionStatus;
  }) {
    const qb = this.commissionRepo
      .createQueryBuilder('commission')
      .leftJoin(User, 'referrer', 'referrer.id = commission.referrerId')
      .leftJoin(User, 'referee', 'referee.id = commission.refereeId')
      .select([
        'commission.id AS id',
        'commission.serviceType AS "serviceType"',
        'commission.purchaseAmountKobo AS "purchaseAmountKobo"',
        'commission.marginKobo AS "marginKobo"',
        'commission.amountKobo AS "amountKobo"',
        'commission.rateBasisPoints AS "rateBasisPoints"',
        'commission.status AS status',
        'commission.reference AS reference',
        'commission.reversalError AS "reversalError"',
        'commission.createdAt AS "createdAt"',
        'commission.creditedAt AS "creditedAt"',
        'commission.reversedAt AS "reversedAt"',
        'referrer.email AS "referrerEmail"',
        'referee.email AS "refereeEmail"',
      ])
      .orderBy('commission.createdAt', 'DESC')
      .offset((options.page - 1) * options.limit)
      .limit(options.limit);

    if (options.status) {
      qb.andWhere('commission.status = :status', { status: options.status });
    }

    const countQb = this.commissionRepo.createQueryBuilder('commission');
    if (options.status) {
      countQb.where('commission.status = :status', { status: options.status });
    }

    const [rows, total, summary] = await Promise.all([
      qb.getRawMany<Record<string, unknown>>(),
      countQb.getCount(),
      this.getCommissionSummary(),
    ]);

    return {
      items: rows.map((row) => ({
        ...row,
        purchaseAmountKobo: Number(row.purchaseAmountKobo),
        marginKobo: Number(row.marginKobo),
        amountKobo: Number(row.amountKobo),
        ratePercent: Number(row.rateBasisPoints) / 100,
      })),
      total,
      page: options.page,
      limit: options.limit,
      summary,
    };
  }

  /** Retry credits/reversals left pending by a wallet failure. */
  async retryPendingCommissions() {
    const result = {
      creditsRetried: 0,
      creditsPaid: 0,
      reversalsRetried: 0,
      reversalsTaken: 0,
      failures: 0,
    };

    const pendingCredits = await this.commissionRepo.find({
      where: { status: ReferralCommissionStatus.PENDING },
      take: 100,
    });
    for (const commission of pendingCredits) {
      result.creditsRetried += 1;
      try {
        const transaction = await this.transactionRepo.findOne({
          where: { id: commission.transactionId },
        });
        if (!transaction || transaction.status !== TransactionStatus.SUCCESS) {
          await this.commissionRepo.update(commission.id, {
            status: ReferralCommissionStatus.REVERSED,
            reversedAt: new Date(),
            reversalError: 'Purchase is no longer successful; credit cancelled',
          });
          continue;
        }
        if (!(await this.walletsService.ledgerReferenceExists(commission.reference))) {
          const referrer = await this.usersService.findById(commission.referrerId);
          const referrerLimit = referrer
            ? getTierLimit(effectiveWalletTier(referrer)).maxBalanceKobo
            : null;
          await this.walletsService.credit(
            commission.referrerId,
            commission.amountKobo,
            LedgerEntryType.COMMISSION,
            commission.reference,
            `Referral commission (${this.serviceLabel(commission.serviceType)})`,
            commission.transactionId,
            referrerLimit,
          );
        }
        await this.markCommissionCredited(commission.transactionId);
        result.creditsPaid += 1;
      } catch (error) {
        result.failures += 1;
        this.logger.warn(`Retry commission credit failed for ${commission.transactionId}`, error);
      }
    }

    const pendingReversals = await this.commissionRepo.find({
      where: { status: ReferralCommissionStatus.REVERSAL_PENDING },
      take: 100,
    });
    for (const commission of pendingReversals) {
      result.reversalsRetried += 1;
      const reversalReference = `REF-COMM-REV-${commission.transactionId}`;
      try {
        if (!(await this.walletsService.ledgerReferenceExists(reversalReference))) {
          await this.walletsService.debit(
            commission.referrerId,
            commission.amountKobo,
            LedgerEntryType.REVERSAL,
            reversalReference,
            'Referral commission reversed: the purchase was refunded',
            commission.transactionId,
          );
        }
        await this.commissionRepo.update(commission.id, {
          status: ReferralCommissionStatus.REVERSED,
          reversedAt: new Date(),
          reversalError: null,
        });
        result.reversalsTaken += 1;
      } catch (error) {
        result.failures += 1;
        this.logger.warn(`Retry commission reversal failed for ${commission.transactionId}`, error);
      }
    }

    return result;
  }

  async getSettings(): Promise<ReferralSettings> {
    return this.settingsService.getReferralSettings();
  }

  async updateSettings(patch: ReferralSettingsPatch): Promise<ReferralSettings> {
    const commission = patch.commission;
    if (commission) {
      const current = await this.settingsService.getReferralSettings();
      const duration = commission.duration ?? current.commission.duration;
      const endDate =
        commission.endDate !== undefined ? commission.endDate : current.commission.endDate;
      if (duration === ReferralCommissionDuration.UNTIL_DATE && !endDate) {
        throw new BadRequestException('Choose an end date for the commission programme.');
      }
      if (endDate) {
        const end = new Date(`${endDate}T00:00:00Z`);
        if (Number.isNaN(end.getTime())) {
          throw new BadRequestException('End date must be a valid date.');
        }
      }
      for (const [service, rate] of Object.entries(commission.services ?? {})) {
        if (!COMMISSIONABLE_SERVICES.includes(service as ServiceType)) {
          throw new BadRequestException(`Commission is not available for service ${service}.`);
        }
        if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100) {
          throw new BadRequestException(`Commission rate for ${service} must be between 0 and 100.`);
        }
      }
    }
    return this.settingsService.updateReferralSettings(patch);
  }

  private async creditCommission(
    referrerId: string,
    amountKobo: number,
    reference: string,
    transaction: Transaction,
  ): Promise<void> {
    if (!(await this.walletsService.ledgerReferenceExists(reference))) {
      const referrer = await this.usersService.findById(referrerId);
      const referrerLimit = referrer
        ? getTierLimit(effectiveWalletTier(referrer)).maxBalanceKobo
        : null;
      await this.walletsService.credit(
        referrerId,
        amountKobo,
        LedgerEntryType.COMMISSION,
        reference,
        `Referral commission: ${this.serviceLabel(transaction.serviceType)} purchase by your referral`,
        transaction.id,
        referrerLimit,
      );
    }
  }

  private async markCommissionCredited(transactionId: string): Promise<void> {
    await this.commissionRepo.update(
      { transactionId, status: ReferralCommissionStatus.PENDING },
      { status: ReferralCommissionStatus.CREDITED, creditedAt: new Date() },
    );
  }

  private async getCommissionSummary() {
    const raw = await this.commissionRepo
      .createQueryBuilder('commission')
      .select(
        `COALESCE(SUM(commission.amountKobo) FILTER (WHERE commission.status = '${ReferralCommissionStatus.CREDITED}'), 0)`,
        'creditedKobo',
      )
      .addSelect(
        `COALESCE(SUM(commission.amountKobo) FILTER (WHERE commission.status = '${ReferralCommissionStatus.REVERSED}'), 0)`,
        'reversedKobo',
      )
      .addSelect(
        `COALESCE(SUM(commission.amountKobo) FILTER (WHERE commission.status = '${ReferralCommissionStatus.REVERSAL_PENDING}'), 0)`,
        'reversalPendingKobo',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE commission.status = '${ReferralCommissionStatus.PENDING}')`,
        'pendingCredits',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE commission.status = '${ReferralCommissionStatus.REVERSAL_PENDING}')`,
        'pendingReversals',
      )
      .getRawOne<Record<string, string>>();

    return {
      creditedKobo: Number(raw?.creditedKobo ?? 0),
      reversedKobo: Number(raw?.reversedKobo ?? 0),
      reversalPendingKobo: Number(raw?.reversalPendingKobo ?? 0),
      pendingCredits: Number(raw?.pendingCredits ?? 0),
      pendingReversals: Number(raw?.pendingReversals ?? 0),
    };
  }

  private isCommissionWindowOpen(settings: ReferralCommissionSettings): boolean {
    if (!settings.enabled) return false;
    if (settings.duration !== ReferralCommissionDuration.UNTIL_DATE) return true;
    if (!settings.endDate) return false;
    const end = new Date(`${settings.endDate}T23:59:59.999Z`);
    if (Number.isNaN(end.getTime())) return false;
    return Date.now() <= end.getTime();
  }

  /** The realised margin recorded when the purchase was priced. */
  private readMargin(transaction: Transaction): number | null {
    const pricing = (transaction.metadata as { pricing?: Record<string, unknown> } | null)?.pricing;
    if (!pricing) return null;
    const cost = Number(pricing.costPrice);
    if (!Number.isFinite(cost)) return null;
    const margin = Number(pricing.margin ?? Number(pricing.totalAmount) - cost);
    if (!Number.isFinite(margin) || !Number.isInteger(margin)) return null;
    return margin;
  }

  private serviceLabel(serviceType: ServiceType): string {
    return serviceType.charAt(0) + serviceType.slice(1).toLowerCase();
  }

  private formatNaira(kobo: number): string {
    return `₦${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;
  }
}

function startOfMonth(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
}
