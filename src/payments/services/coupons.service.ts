import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { In, MoreThanOrEqual, Repository } from 'typeorm';
import { randomBytes, randomInt, randomUUID } from 'crypto';
import { LedgerEntryType, PaymentStatus, UserStatus } from '@vtu/types';
import { Coupon, type CouponKind } from '../entities/coupon.entity';
import { Payment } from '../entities/payment.entity';
import { DataSource } from 'typeorm';
import { WalletsService } from '../../wallets/services/wallets.service';
import { NotificationsService } from '../../notifications/services/notifications.service';
import { UsersService } from '../../users/services/users.service';
import { User } from '../../users/entities/user.entity';
import { SettingsService } from '../../settings/services/settings.service';
import { effectiveWalletTier, getTierLimit } from '../../common/compliance/cbn-wallet-limits';

export interface CouponAdminView {
  id: string;
  code: string;
  amountKobo: number;
  status: string;
  kind: string;
  batchId: string | null;
  eventName: string | null;
  assignedUserId: string | null;
  assignedUserEmail: string | null;
  assignedUserName: string | null;
  createdByUserId: string;
  createdByEmail: string;
  createdByRole: string | null;
  redeemedByUserId: string | null;
  redeemedByEmail: string | null;
  redeemedAt: Date | null;
  redemptionReference: string | null;
  expiresAt: Date | null;
  note: string | null;
  createdAt: Date;
}

export interface CouponReportDaily {
  date: string;
  created: number;
  createdValueKobo: number;
  redeemed: number;
  redeemedValueKobo: number;
}

export interface CouponReport {
  range: { from: string | null; to: string | null };
  totals: {
    total: number;
    totalValueKobo: number;
    active: number;
    activeValueKobo: number;
    redeemed: number;
    redeemedValueKobo: number;
    void: number;
    expired: number;
    free: number;
    freeValueKobo: number;
    purchased: number;
    purchasedValueKobo: number;
  };
  daily: CouponReportDaily[];
}

export interface CouponActor {
  id: string;
  email?: string | null;
  role?: string | null;
  roles?: string[] | null;
}

const MAX_BULK_QUANTITY = 500;
/** Most coupons one account may redeem in one UTC day. */
const MAX_DAILY_REDEMPTIONS_PER_USER = 20;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Stop spreadsheet formula injection (=, +, -, @ at the start of a cell).
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function randomCode(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET.charAt((bytes[i] ?? 0) % CODE_ALPHABET.length);
  }
  return out;
}

@Injectable()
export class CouponsService {
  constructor(
    @InjectRepository(Coupon)
    private readonly couponRepo: Repository<Coupon>,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly walletsService: WalletsService,
    private readonly notificationsService: NotificationsService,
    private readonly usersService: UsersService,
    private readonly settingsService: SettingsService,
  ) {}

  /** Customer applies a coupon code. Credits the wallet once. */
  async redeem(userId: string, rawCode: string): Promise<{
    code: string;
    amountKobo: number;
    reference: string;
    message: string;
  }> {
    const methods = await this.settingsService.getFundingMethods();
    if (!methods.coupon) {
      throw new BadRequestException('Coupon funding is turned off.');
    }
    const code = rawCode.trim().toUpperCase();
    if (!code) throw new BadRequestException('Enter a coupon code.');

    const coupon = await this.couponRepo.findOne({ where: { code } });
    if (!coupon) {
      throw new BadRequestException('This coupon code is not valid.');
    }
    if (coupon.status === 'REDEEMED') {
      throw new BadRequestException('This coupon has already been used.');
    }
    if (coupon.status !== 'ACTIVE') {
      throw new BadRequestException('This coupon is no longer active.');
    }
    if (coupon.assignedUserId && coupon.assignedUserId !== userId) {
      throw new BadRequestException('This coupon was not issued to your account.');
    }
    if (coupon.expiresAt && coupon.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This coupon has expired.');
    }
    if (coupon.amountKobo <= 0) {
      throw new BadRequestException('This coupon has no value.');
    }

    const user = await this.usersService.findByIdWithKycOrFail(userId);
    if (user.status !== UserStatus.ACTIVE) {
      throw new BadRequestException('Your account is not active. Contact support.');
    }

    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    const tierLimit = getTierLimit(effectiveWalletTier(user));
    if (
      tierLimit.maxBalanceKobo !== null &&
      Number(wallet.availableBalance) + coupon.amountKobo > tierLimit.maxBalanceKobo
    ) {
      throw new BadRequestException(
        `This coupon would pass your Tier ${tierLimit.tier} wallet limit of ₦${(tierLimit.maxBalanceKobo / 100).toLocaleString('en-NG')}. Complete KYC to raise your tier.`,
      );
    }

    const reference = `COUPON-${coupon.id}`;
    const now = new Date();

    // Serialize per user so the daily limit and the coupon claim are atomic.
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let claim: { affected?: number };
    try {
      await queryRunner.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `coupon-daily:${userId}`,
      ]);
      const couponRepo = queryRunner.manager.getRepository(Coupon);
      const redeemedToday = await couponRepo.count({
        where: { redeemedByUserId: userId, redeemedAt: MoreThanOrEqual(startOfDay) },
      });
      if (redeemedToday >= MAX_DAILY_REDEMPTIONS_PER_USER) {
        throw new BadRequestException(
          `You can apply up to ${MAX_DAILY_REDEMPTIONS_PER_USER} coupons per day. Try again tomorrow.`,
        );
      }
      claim = await couponRepo.update(
        { id: coupon.id, status: 'ACTIVE' },
        {
          status: 'REDEEMED',
          redeemedByUserId: userId,
          redeemedAt: now,
          redemptionReference: reference,
        },
      );
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
    if (!claim!.affected) {
      throw new BadRequestException('This coupon has already been used.');
    }

    // A purchased coupon is wallet funding. Only a free coupon is a bonus.
    const entryType =
      coupon.kind === 'PURCHASED' ? LedgerEntryType.WALLET_FUNDING : LedgerEntryType.BONUS;
    try {
      if (!(await this.walletsService.ledgerReferenceExists(reference))) {
        await this.walletsService.credit(
          userId,
          coupon.amountKobo,
          entryType,
          reference,
          `Coupon funding (${coupon.code})`,
          undefined,
          tierLimit.maxBalanceKobo,
        );
      }
      await this.paymentRepo.save(
        this.paymentRepo.create({
          userId,
          walletId: wallet.id,
          reference: `CP-${coupon.id}`,
          amount: coupon.amountKobo,
          status: PaymentStatus.COMPLETED,
          gateway: 'coupon',
          gatewayReference: coupon.code,
          metadata: {
            couponId: coupon.id,
            couponCode: coupon.code,
            couponKind: coupon.kind,
            createdByEmail: coupon.createdByEmail,
            creditedAmountKobo: coupon.amountKobo,
          },
          verifiedAt: now,
        }),
      );
    } catch (error) {
      // Put the coupon back if the credit did not happen.
      try {
        if (!(await this.walletsService.ledgerReferenceExists(reference))) {
          await this.couponRepo.update(
            { id: coupon.id, status: 'REDEEMED', redeemedByUserId: userId },
            {
              status: 'ACTIVE',
              redeemedByUserId: null,
              redeemedAt: null,
              redemptionReference: null,
            },
          );
        }
      } catch {
        // The coupon stays redeemed and support can check the ledger.
      }
      throw error;
    }

    const amountText = `₦${(coupon.amountKobo / 100).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
    })}`;
    await this.notificationsService.create({
      userId,
      event: 'WALLET_FUNDED',
      title: 'Coupon applied',
      body: `Your wallet has been credited with ${amountText} from coupon ${coupon.code}.`,
      metadata: { couponId: coupon.id, couponCode: coupon.code, amountKobo: coupon.amountKobo },
    });

    return {
      code: coupon.code,
      amountKobo: coupon.amountKobo,
      reference,
      message: `${amountText} added to your wallet.`,
    };
  }

  private validateAmount(amountKobo: number): number {
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
      throw new BadRequestException('Coupon amount must be greater than zero.');
    }
    if (amountKobo > 10_000_000_00) {
      throw new BadRequestException('Coupon amount is too large.');
    }
    return Math.round(amountKobo);
  }

  private async resolveActor(actor: CouponActor): Promise<{
    id: string;
    email: string;
    role: string | null;
  }> {
    const actorRole =
      actor.role ?? (actor.roles && actor.roles.length ? actor.roles[0] : null) ?? null;
    let actorEmail = actor.email ?? null;
    if (!actorEmail) {
      const actorUser = await this.usersService.findByIdOrFail(actor.id);
      actorEmail = actorUser.email;
    }
    return { id: actor.id, email: actorEmail, role: actorRole };
  }

  private normalizePrefix(prefix?: string | null): string {
    const raw = (prefix ?? '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!raw) return 'SRK';
    if (raw.length < 2 || raw.length > 12) {
      throw new BadRequestException('Code prefix must be 2 to 12 characters (letters, numbers, dash or underscore).');
    }
    return raw;
  }

  private async generateUniqueCodes(count: number, prefix: string): Promise<string[]> {
    const codes = new Set<string>();
    for (let round = 0; round < 25 && codes.size < count; round += 1) {
      const needed = count - codes.size;
      const batch = new Set<string>();
      while (batch.size < needed) {
        batch.add(`${prefix}-${randomCode(4)}-${randomCode(4)}`);
      }
      const existing = await this.couponRepo.find({
        where: { code: In([...batch]) },
        select: ['code'],
      });
      const taken = new Set(existing.map((c) => c.code));
      for (const candidate of batch) {
        if (!taken.has(candidate)) codes.add(candidate);
      }
    }
    if (codes.size < count) {
      throw new BadRequestException('Could not generate enough unique coupon codes. Try again.');
    }
    return [...codes].slice(0, count);
  }

  /** Admin / finance: generate a coupon for a customer (free or purchased). */
  async create(
    actor: CouponActor,
    input: {
      amountKobo: number;
      assignedUserEmail?: string | null;
      kind?: CouponKind;
      expiresAt?: Date | null;
      note?: string | null;
      code?: string | null;
      eventName?: string | null;
      batchId?: string | null;
    },
  ): Promise<CouponAdminView> {
    const amountKobo = this.validateAmount(input.amountKobo);

    let assignedUserId: string | null = null;
    if (input.assignedUserEmail && input.assignedUserEmail.trim()) {
      const email = input.assignedUserEmail.trim().toLowerCase();
      const target = await this.userRepo.findOne({ where: { email } });
      if (!target) {
        throw new NotFoundException('No user with this email address.');
      }
      assignedUserId = target.id;
    }

    let code: string;
    if (input.code && input.code.trim()) {
      code = input.code.trim().toUpperCase();
      if (!/^[A-Z0-9_-]{8,24}$/.test(code)) {
        throw new BadRequestException(
          'Coupon code must be 8 to 24 characters (letters, numbers, dash or underscore).',
        );
      }
      const taken = await this.couponRepo.findOne({ where: { code } });
      if (taken) throw new BadRequestException('This coupon code already exists.');
    } else {
      code = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const candidate = `SRK-${randomCode(4)}-${randomCode(4)}`;
        if (!(await this.couponRepo.findOne({ where: { code: candidate } }))) {
          code = candidate;
          break;
        }
      }
      if (!code) throw new BadRequestException('Could not generate a coupon code. Try again.');
    }

    const resolved = await this.resolveActor(actor);
    const coupon = await this.couponRepo.save(
      this.couponRepo.create({
        code,
        amountKobo,
        status: 'ACTIVE',
        kind: input.kind === 'PURCHASED' ? 'PURCHASED' : 'FREE',
        assignedUserId,
        batchId: input.batchId ?? null,
        eventName: input.eventName?.trim() || null,
        createdByUserId: resolved.id,
        createdByEmail: resolved.email,
        createdByRole: resolved.role,
        expiresAt: input.expiresAt ?? null,
        note: input.note?.trim() || null,
      }),
    );

    const [view] = await this.toAdminViews([coupon]);
    return view!;
  }

  /** Build one amount per coupon for a bulk run (fixed, random or chosen list). */
  private resolveBulkAmounts(
    quantity: number,
    input: {
      amountKobo?: number | null;
      amountMode?: 'FIXED' | 'RANDOM' | 'CHOICE' | null;
      minAmountKobo?: number | null;
      maxAmountKobo?: number | null;
      amountsKobo?: number[] | null;
    },
  ): number[] {
    const mode = input.amountMode ?? 'FIXED';
    if (mode === 'RANDOM') {
      const minNaira = Math.ceil(this.validateAmount(input.minAmountKobo ?? 0) / 100);
      const maxNaira = Math.floor(this.validateAmount(input.maxAmountKobo ?? 0) / 100);
      if (minNaira > maxNaira) {
        throw new BadRequestException('Minimum amount must not be more than the maximum amount.');
      }
      const out: number[] = [];
      for (let i = 0; i < quantity; i += 1) {
        out.push(randomInt(minNaira, maxNaira + 1) * 100);
      }
      return out;
    }
    if (mode === 'CHOICE') {
      const list = (input.amountsKobo ?? []).map((value) => this.validateAmount(value));
      if (!list.length) {
        throw new BadRequestException('Add at least one amount to choose from.');
      }
      if (list.length > 100) {
        throw new BadRequestException('Add 100 amounts or less.');
      }
      return Array.from({ length: quantity }, (_, i) => list[i % list.length]!);
    }
    const amountKobo = this.validateAmount(input.amountKobo ?? 0);
    return Array.from({ length: quantity }, () => amountKobo);
  }

  /** Admin / finance: generate many coupons for one event in one run. */
  async createBulk(
    actor: CouponActor,
    input: {
      amountKobo?: number | null;
      amountMode?: 'FIXED' | 'RANDOM' | 'CHOICE' | null;
      minAmountKobo?: number | null;
      maxAmountKobo?: number | null;
      amountsKobo?: number[] | null;
      quantity: number;
      eventName: string;
      kind?: CouponKind;
      expiresAt?: Date | null;
      note?: string | null;
      prefix?: string | null;
      codes?: string[] | null;
    },
  ): Promise<{ batchId: string; eventName: string; coupons: CouponAdminView[] }> {
    const customCodes = (input.codes ?? [])
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
    const quantity = customCodes.length || Math.trunc(input.quantity);
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > MAX_BULK_QUANTITY) {
      throw new BadRequestException(`Quantity must be between 1 and ${MAX_BULK_QUANTITY}.`);
    }
    const eventName = input.eventName?.trim() ?? '';
    if (!eventName) {
      throw new BadRequestException('Enter an event name.');
    }
    if (eventName.length > 120) {
      throw new BadRequestException('Event name must be 120 characters or less.');
    }
    let codes: string[];
    if (customCodes.length) {
      if (new Set(customCodes).size !== customCodes.length) {
        throw new BadRequestException('Custom codes must not repeat.');
      }
      for (const code of customCodes) {
        if (!/^[A-Z0-9_-]{8,24}$/.test(code)) {
          throw new BadRequestException(
            `Coupon code "${code}" must be 8 to 24 characters (letters, numbers, dash or underscore).`,
          );
        }
      }
      const existing = await this.couponRepo.find({
        where: { code: In(customCodes) },
        select: ['code'],
      });
      if (existing.length) {
        throw new BadRequestException(
          `These coupon codes already exist: ${existing.map((c) => c.code).join(', ')}.`,
        );
      }
      codes = customCodes;
    } else {
      const prefix = this.normalizePrefix(input.prefix);
      codes = await this.generateUniqueCodes(quantity, prefix);
    }
    const amounts = this.resolveBulkAmounts(quantity, input);
    const resolved = await this.resolveActor(actor);
    const batchId = randomUUID();

    const entities = codes.map((code, index) =>
      this.couponRepo.create({
        code,
        amountKobo: amounts[index]!,
        status: 'ACTIVE',
        kind: input.kind === 'PURCHASED' ? 'PURCHASED' : 'FREE',
        assignedUserId: null,
        batchId,
        eventName,
        createdByUserId: resolved.id,
        createdByEmail: resolved.email,
        createdByRole: resolved.role,
        expiresAt: input.expiresAt ?? null,
        note: input.note?.trim() || null,
      }),
    );
    const saved = await this.couponRepo.save(entities);
    const coupons = await this.toAdminViews(saved);
    return { batchId, eventName, coupons };
  }

  /** Parse optional YYYY-MM-DD date filters into a UTC day range. */
  private parseDateRange(filter?: { from?: string | null; to?: string | null }): {
    from: Date | null;
    to: Date | null;
  } {
    const parse = (value: string | null | undefined, endOfDay: boolean): Date | null => {
      if (!value || !value.trim()) return null;
      const raw = value.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        throw new BadRequestException('Date filter must use YYYY-MM-DD.');
      }
      const d = new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
      if (Number.isNaN(d.getTime())) {
        throw new BadRequestException('Date filter is not valid.');
      }
      return d;
    };
    const from = parse(filter?.from, false);
    const to = parse(filter?.to, true);
    if (from && to && from.getTime() > to.getTime()) {
      throw new BadRequestException('Start date must not be after end date.');
    }
    return { from, to };
  }

  /** Admin / finance: list coupons with creator and user names. */
  async list(filter?: {
    batchId?: string;
    from?: string | null;
    to?: string | null;
  }): Promise<CouponAdminView[]> {
    const { from, to } = this.parseDateRange(filter);
    const qb = this.couponRepo.createQueryBuilder('c');
    if (filter?.batchId) qb.andWhere('c.batchId = :batchId', { batchId: filter.batchId });
    if (from) qb.andWhere('c.createdAt >= :from', { from });
    if (to) qb.andWhere('c.createdAt <= :to', { to });
    qb.orderBy('c.createdAt', 'DESC').take(1000);
    const coupons = await qb.getMany();
    return this.toAdminViews(coupons);
  }

  /** Admin / finance: coupon report with totals and a per-day breakdown. */
  async report(filter?: {
    batchId?: string;
    from?: string | null;
    to?: string | null;
  }): Promise<CouponReport> {
    const { from, to } = this.parseDateRange(filter);

    const totalsQb = this.couponRepo.createQueryBuilder('c');
    if (filter?.batchId) totalsQb.andWhere('c.batchId = :batchId', { batchId: filter.batchId });
    if (from) totalsQb.andWhere('c.createdAt >= :from', { from });
    if (to) totalsQb.andWhere('c.createdAt <= :to', { to });
    const totalsRow = await totalsQb
      .select('COUNT(*)', 'total')
      .addSelect('COALESCE(SUM(c."amountKobo"), 0)', 'totalValue')
      .addSelect("COUNT(*) FILTER (WHERE c.\"status\" = 'ACTIVE')", 'active')
      .addSelect("COALESCE(SUM(c.\"amountKobo\") FILTER (WHERE c.\"status\" = 'ACTIVE'), 0)", 'activeValue')
      .addSelect("COUNT(*) FILTER (WHERE c.\"status\" = 'VOID')", 'void')
      .addSelect("COUNT(*) FILTER (WHERE c.\"status\" = 'EXPIRED')", 'expired')
      .addSelect("COUNT(*) FILTER (WHERE c.\"kind\" = 'FREE')", 'free')
      .addSelect("COALESCE(SUM(c.\"amountKobo\") FILTER (WHERE c.\"kind\" = 'FREE'), 0)", 'freeValue')
      .addSelect("COUNT(*) FILTER (WHERE c.\"kind\" = 'PURCHASED')", 'purchased')
      .addSelect("COALESCE(SUM(c.\"amountKobo\") FILTER (WHERE c.\"kind\" = 'PURCHASED'), 0)", 'purchasedValue')
      .getRawOne<Record<string, string | null>>();

    // Redeemed totals use the redemption date, the same rule as the daily rows.
    const redeemedTotalsQb = this.couponRepo.createQueryBuilder('c');
    if (filter?.batchId) redeemedTotalsQb.andWhere('c.batchId = :batchId', { batchId: filter.batchId });
    redeemedTotalsQb.andWhere('c.redeemedAt IS NOT NULL');
    if (from) redeemedTotalsQb.andWhere('c.redeemedAt >= :from', { from });
    if (to) redeemedTotalsQb.andWhere('c.redeemedAt <= :to', { to });
    const redeemedTotalsRow = await redeemedTotalsQb
      .select('COUNT(*)', 'redeemed')
      .addSelect('COALESCE(SUM(c."amountKobo"), 0)', 'redeemedValue')
      .getRawOne<Record<string, string | null>>();

    const dayExpr = `TO_CHAR(c."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
    const createdQb = this.couponRepo.createQueryBuilder('c');
    if (filter?.batchId) createdQb.andWhere('c.batchId = :batchId', { batchId: filter.batchId });
    if (from) createdQb.andWhere('c.createdAt >= :from', { from });
    if (to) createdQb.andWhere('c.createdAt <= :to', { to });
    const createdRows = await createdQb
      .select(dayExpr, 'date')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(c."amountKobo"), 0)', 'value')
      .groupBy(dayExpr)
      .getRawMany<{ date: string; count: string; value: string }>();

    const redeemedDayExpr = `TO_CHAR(c."redeemedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
    const redeemedQb = this.couponRepo.createQueryBuilder('c');
    if (filter?.batchId) redeemedQb.andWhere('c.batchId = :batchId', { batchId: filter.batchId });
    redeemedQb.andWhere('c.redeemedAt IS NOT NULL');
    if (from) redeemedQb.andWhere('c.redeemedAt >= :from', { from });
    if (to) redeemedQb.andWhere('c.redeemedAt <= :to', { to });
    const redeemedRows = await redeemedQb
      .select(redeemedDayExpr, 'date')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(c."amountKobo"), 0)', 'value')
      .groupBy(redeemedDayExpr)
      .getRawMany<{ date: string; count: string; value: string }>();

    const days = new Map<string, CouponReportDaily>();
    const dayEntry = (date: string): CouponReportDaily => {
      let entry = days.get(date);
      if (!entry) {
        entry = { date, created: 0, createdValueKobo: 0, redeemed: 0, redeemedValueKobo: 0 };
        days.set(date, entry);
      }
      return entry;
    };
    for (const row of createdRows) {
      const entry = dayEntry(row.date);
      entry.created = Number(row.count);
      entry.createdValueKobo = Number(row.value);
    }
    for (const row of redeemedRows) {
      const entry = dayEntry(row.date);
      entry.redeemed = Number(row.count);
      entry.redeemedValueKobo = Number(row.value);
    }

    const num = (value: string | null | undefined) => Number(value ?? 0);
    return {
      range: {
        from: from ? from.toISOString().slice(0, 10) : null,
        to: to ? to.toISOString().slice(0, 10) : null,
      },
      totals: {
        total: num(totalsRow?.total),
        totalValueKobo: num(totalsRow?.totalValue),
        active: num(totalsRow?.active),
        activeValueKobo: num(totalsRow?.activeValue),
        redeemed: num(redeemedTotalsRow?.redeemed),
        redeemedValueKobo: num(redeemedTotalsRow?.redeemedValue),
        void: num(totalsRow?.void),
        expired: num(totalsRow?.expired),
        free: num(totalsRow?.free),
        freeValueKobo: num(totalsRow?.freeValue),
        purchased: num(totalsRow?.purchased),
        purchasedValueKobo: num(totalsRow?.purchasedValue),
      },
      daily: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  async void(id: string): Promise<CouponAdminView> {
    const result = await this.couponRepo.update({ id, status: 'ACTIVE' }, { status: 'VOID' });
    if (!result.affected) {
      const coupon = await this.couponRepo.findOne({ where: { id } });
      if (!coupon) throw new NotFoundException('Coupon not found');
      throw new BadRequestException('Only an active coupon can be voided.');
    }
    const coupon = await this.couponRepo.findOneOrFail({ where: { id } });
    const [view] = await this.toAdminViews([coupon]);
    return view!;
  }

  /** Admin / finance: end an active coupon early. */
  async expire(id: string): Promise<CouponAdminView> {
    const result = await this.couponRepo.update({ id, status: 'ACTIVE' }, { status: 'EXPIRED' });
    if (!result.affected) {
      const coupon = await this.couponRepo.findOne({ where: { id } });
      if (!coupon) throw new NotFoundException('Coupon not found');
      throw new BadRequestException('Only an active coupon can be expired.');
    }
    const coupon = await this.couponRepo.findOneOrFail({ where: { id } });
    const [view] = await this.toAdminViews([coupon]);
    return view!;
  }

  /** Admin / finance: void every still-active coupon in one batch. */
  async voidBatch(batchId: string): Promise<{ batchId: string; voided: number }> {
    const result = await this.couponRepo.update(
      { batchId, status: 'ACTIVE' },
      { status: 'VOID' },
    );
    return { batchId, voided: result.affected ?? 0 };
  }

  /** Admin / finance: coupon history as CSV, with creator and redeemer. */
  async exportCsv(filter?: {
    batchId?: string;
    from?: string | null;
    to?: string | null;
  }): Promise<string> {
    const { from, to } = this.parseDateRange(filter);
    const qb = this.couponRepo.createQueryBuilder('c');
    if (filter?.batchId) qb.andWhere('c.batchId = :batchId', { batchId: filter.batchId });
    if (from) qb.andWhere('c.createdAt >= :from', { from });
    if (to) qb.andWhere('c.createdAt <= :to', { to });
    qb.orderBy('c.createdAt', 'DESC');
    const coupons = await this.toAdminViews(await qb.getMany());
    const header = [
      'Code',
      'Amount (NGN)',
      'Kind',
      'Status',
      'Event',
      'Batch ID',
      'Assigned To',
      'Created By',
      'Created By Role',
      'Created At',
      'Redeemed By',
      'Redeemed By User ID',
      'Redeemed At',
      'Redemption Reference',
      'Expires At',
      'Note',
    ];
    const lines = [header.map(csvCell).join(',')];
    for (const c of coupons) {
      lines.push(
        [
          c.code,
          (c.amountKobo / 100).toFixed(2),
          c.kind,
          c.status,
          c.eventName,
          c.batchId,
          c.assignedUserEmail,
          c.createdByEmail,
          c.createdByRole,
          c.createdAt ? new Date(c.createdAt).toISOString() : '',
          c.redeemedByEmail,
          c.redeemedByUserId,
          c.redeemedAt ? new Date(c.redeemedAt).toISOString() : '',
          c.redemptionReference,
          c.expiresAt ? new Date(c.expiresAt).toISOString() : '',
          c.note,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return lines.join('\n');
  }

  private async toAdminViews(coupons: Coupon[]): Promise<CouponAdminView[]> {
    const ids = new Set<string>();
    for (const c of coupons) {
      if (c.assignedUserId) ids.add(c.assignedUserId);
      if (c.redeemedByUserId) ids.add(c.redeemedByUserId);
    }
    const users = ids.size
      ? await this.userRepo.find({
          where: { id: In([...ids]) },
          select: ['id', 'email', 'firstName', 'lastName'],
        })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return coupons.map((c) => {
      const assigned = c.assignedUserId ? byId.get(c.assignedUserId) : null;
      const redeemer = c.redeemedByUserId ? byId.get(c.redeemedByUserId) : null;
      return {
        id: c.id,
        code: c.code,
        amountKobo: Number(c.amountKobo),
        status: c.status,
        kind: c.kind,
        batchId: c.batchId ?? null,
        eventName: c.eventName ?? null,
        assignedUserId: c.assignedUserId,
        assignedUserEmail: assigned?.email ?? null,
        assignedUserName: assigned ? `${assigned.firstName} ${assigned.lastName}`.trim() : null,
        createdByUserId: c.createdByUserId,
        createdByEmail: c.createdByEmail,
        createdByRole: c.createdByRole,
        redeemedByUserId: c.redeemedByUserId,
        redeemedByEmail: redeemer?.email ?? null,
        redeemedAt: c.redeemedAt,
        redemptionReference: c.redemptionReference ?? null,
        expiresAt: c.expiresAt,
        note: c.note,
        createdAt: c.createdAt,
      };
    });
  }
}
