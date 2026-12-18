import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import * as argon2 from 'argon2';
import { User } from '../entities/user.entity';
import { UserRole, UserStatus } from '@vtu/types';
import { RegisterDto, normalizePhoneNumber } from '@vtu/validation';

@Injectable()
export class UsersService implements OnModuleInit {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  async findById(id: string): Promise<User | null> {
    return this.userRepo.findOne({ where: { id } });
  }

  async findByIdOrFail(id: string): Promise<User> {
    const user = await this.findById(id);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  /** Loads the account with its KYC status for funding checks. */
  async findByIdWithKyc(id: string): Promise<User | null> {
    return this.userRepo.findOne({
      where: { id },
      select: [
        'id',
        'firstName',
        'lastName',
        'username',
        'email',
        'phone',
        'status',
        'role',
        'roles',
        'kycTier',
        'identityVerified',
        'createdAt',
      ],
    });
  }

  async findByIdWithKycOrFail(id: string): Promise<User> {
    const user = await this.findByIdWithKyc(id);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  /**
   * Mark the account as identity-verified. The BVN, NIN and date of birth are
   * checked by the provider and never persisted, so this flag carries the
   * verified state.
   */
  async markIdentityVerifiedFlag(
    userId: string,
  ): Promise<{ kycTier: number; identityVerified: boolean }> {
    const user = await this.findByIdWithKycOrFail(userId);
    const stored = Number(user.kycTier) || 1;
    const tier = Math.min(Math.max(stored, 1), 3);
    await this.userRepo.update(userId, {
      identityVerified: true,
      kycTier: tier,
    });
    return { kycTier: tier, identityVerified: true };
  }

  /**
   * Accounts made before usernames existed still need a handle for referrals.
   * Run the backfill once when the API starts; it is idempotent.
   */
  async onModuleInit(): Promise<void> {
    await this.backfillUsernames();
    await this.backfillPhoneNumbers();
    await this.backfillRoles();
  }

  /**
   * Accounts made before multiple roles get their existing single role as a
   * one-item list. Idempotent, so it is safe on every start.
   */
  async backfillRoles(): Promise<number> {
    try {
      const rows: Array<{ id: string }> = await this.userRepo.query(`
        UPDATE users
        SET roles = ARRAY[role::text]
        WHERE roles IS NULL OR cardinality(roles) = 0
        RETURNING id
      `);
      if (rows.length > 0) {
        this.logger.log(`Role lists backfilled: ${rows.length}`);
      }
      return rows.length;
    } catch (error) {
      this.logger.warn('Role list backfill failed', error as Error);
      return 0;
    }
  }

  /**
   * Stores every phone number in the same +234… format so a duplicate is
   * caught no matter how the user types it. Rows that would collide with
   * another account are left alone.
   */
  async backfillPhoneNumbers(): Promise<number> {
    try {
      const rows: Array<{ id: string }> = await this.userRepo.query(`
        WITH candidates AS (
          SELECT u.id,
                 CASE
                   WHEN regexp_replace(u.phone, '[^0-9]', '', 'g') ~ '^234[0-9]{10}$'
                     THEN '+' || regexp_replace(u.phone, '[^0-9]', '', 'g')
                   WHEN regexp_replace(u.phone, '[^0-9]', '', 'g') ~ '^0[0-9]{10}$'
                     THEN '+234' || substr(regexp_replace(u.phone, '[^0-9]', '', 'g'), 2)
                   WHEN regexp_replace(u.phone, '[^0-9]', '', 'g') ~ '^[789][0-9]{9}$'
                     THEN '+234' || regexp_replace(u.phone, '[^0-9]', '', 'g')
                   ELSE u.phone
                 END AS new_phone
          FROM users u
          WHERE u.phone IS NOT NULL
        )
        UPDATE users u
        SET phone = c.new_phone
        FROM candidates c
        WHERE u.id = c.id
          AND c.new_phone <> u.phone
          AND NOT EXISTS (
            SELECT 1 FROM users other
            WHERE other.phone = c.new_phone AND other.id <> u.id
          )
        RETURNING u.id
      `);
      if (rows.length > 0) {
        this.logger.log(`Phone numbers normalized: ${rows.length}`);
      }
      return rows.length;
    } catch (error) {
      this.logger.warn('Phone number normalization failed', error as Error);
      return 0;
    }
  }

  /**
   * Gives every account without a username one. Older accounts reuse their
   * referral code; the rare account with no code (the seeded admin) gets one
   * from its email address.
   */
  async backfillUsernames(): Promise<{ fromReferralCode: number; generated: number }> {
    let fromReferralCode = 0;
    try {
      const rows: Array<{ id: string }> = await this.userRepo.query(`
        UPDATE users u
        SET username = LOWER(u."referralCode")
        FROM (
          SELECT candidate.id, LOWER(candidate."referralCode") AS handle
          FROM users candidate
          WHERE candidate.username IS NULL
            AND candidate."referralCode" IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM users taken
              WHERE LOWER(taken.username) = LOWER(candidate."referralCode")
            )
        ) source
        WHERE u.id = source.id
        RETURNING u.id
      `);
      fromReferralCode = rows.length;
    } catch (error) {
      this.logger.warn('Username backfill from referral codes failed', error as Error);
    }

    let generated = 0;
    const pending = await this.userRepo.find({
      where: { username: IsNull() },
      select: ['id', 'email'],
      take: 100,
    });
    for (const user of pending) {
      const username = await this.nextAvailableUsername(user.email);
      if (!username) continue;
      try {
        const result = await this.userRepo.update({ id: user.id, username: IsNull() }, { username });
        if (result.affected) generated += 1;
      } catch (error) {
        this.logger.warn(`Could not set a username for account ${user.id}`, error as Error);
      }
    }

    if (fromReferralCode + generated > 0) {
      this.logger.log(
        `Usernames backfilled: ${fromReferralCode} from referral codes, ${generated} from email addresses`,
      );
    }
    return { fromReferralCode, generated };
  }

  private async nextAvailableUsername(email: string): Promise<string | null> {
    const cleaned = (email.split('@')[0] ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '')
      .slice(0, 16);
    const base = cleaned.length >= 3 ? cleaned : `user${cleaned}`;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const suffix = attempt === 0 ? '' : String(attempt);
      const candidate = `${base.slice(0, 20 - suffix.length)}${suffix}`;
      if (!(await this.findByUsername(candidate))) return candidate;
    }
    return null;
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.userRepo.findOne({
      where: { email: email.toLowerCase() },
      select: ['id', 'firstName', 'lastName', 'username', 'email', 'phone', 'passwordHash', 'status', 'emailVerified', 'phoneVerified', 'role', 'roles', 'tokenVersion', 'referralCode', 'createdAt'],
    });
  }

  async findByPhone(phone: string): Promise<User | null> {
    return this.userRepo.findOne({ where: { phone } });
  }

  /** Case-insensitive lookup for the public handle. */
  async findByUsername(username: string): Promise<User | null> {
    return this.userRepo
      .createQueryBuilder('user')
      .where('LOWER(user.username) = :username', { username: username.trim().toLowerCase() })
      .getOne();
  }

  /** Case-insensitive lookup for legacy auto-generated referral codes. */
  async findByReferralCode(code: string): Promise<User | null> {
    return this.userRepo
      .createQueryBuilder('user')
      .where('LOWER(user.referralCode) = :code', { code: code.trim().toLowerCase() })
      .getOne();
  }

  async create(dto: RegisterDto): Promise<User> {
    const phone = normalizePhoneNumber(dto.phone);

    // Check email uniqueness
    const existingEmail = await this.findByEmail(dto.email);
    if (existingEmail) {
      throw new ConflictException('An account with this email already exists');
    }

    // Check phone uniqueness
    const existingPhone = await this.findByPhone(phone);
    if (existingPhone) {
      throw new ConflictException('An account with this phone number already exists');
    }

    // Usernames are case-insensitive and double as the referral identity.
    const username = dto.username.trim().toLowerCase();
    if (await this.findByUsername(username)) {
      throw new ConflictException('This username is already taken');
    }
    // A legacy referral code must not collide with the new handle, or a
    // referral lookup would be ambiguous.
    if (await this.findByReferralCode(username)) {
      throw new ConflictException('This username is already taken');
    }

    // Validate the referrer username (legacy referral codes still work)
    let referredByUserId: string | null = null;
    if (dto.referralCode) {
      // Accept a leading "@" so users can type "@name" without an error.
      const handle = dto.referralCode.trim().replace(/^@+/, '').toLowerCase();
      const referrer =
        (await this.findByUsername(handle)) ?? (await this.findByReferralCode(handle));
      if (!referrer) {
        throw new BadRequestException('Invalid referral username');
      }
      referredByUserId = referrer.id;
    }

    const passwordHash = await argon2.hash(dto.password);
    // New accounts share their username as the referral handle.
    const referralCode = username;

    const user = this.userRepo.create({
      firstName: dto.firstName,
      lastName: dto.lastName,
      username,
      email: dto.email.toLowerCase(),
      phone,
      passwordHash,
      referralCode,
      referredByUserId,
      status: UserStatus.PENDING_VERIFICATION,
      role: UserRole.CUSTOMER,
      roles: [UserRole.CUSTOMER],
    });

    try {
      return await this.userRepo.save(user);
    } catch (error) {
      // Two sign-ups can pass the checks above at the same time; the unique
      // index is the real guard. Report a clean conflict instead of a 500.
      if (isUniqueViolation(error, 'email')) {
        throw new ConflictException('An account with this email already exists');
      }
      if (isUniqueViolation(error, 'phone')) {
        throw new ConflictException('An account with this phone number already exists');
      }
      if (isUniqueViolation(error, 'username') || isUniqueViolation(error, 'referralCode')) {
        throw new ConflictException('This username is already taken');
      }
      throw error;
    }
  }

  async findByIdWithSecrets(id: string): Promise<User | null> {
    return this.userRepo.findOne({
      where: { id },
      select: ['id', 'email', 'passwordHash', 'pinHash', 'pinAttempts', 'pinLockedUntil', 'status', 'role', 'roles'],
    });
  }

  async incrementPinAttempts(id: string): Promise<void> {
    await this.userRepo.increment({ id }, 'pinAttempts', 1);
  }

  async resetPinAttempts(id: string): Promise<void> {
    await this.userRepo.update(id, { pinAttempts: 0, pinLockedUntil: null });
  }

  async lockPin(id: string, lockedUntil: Date): Promise<void> {
    await this.userRepo.update(id, { pinLockedUntil: lockedUntil, pinAttempts: 0 });
  }

  async updateLastLogin(id: string): Promise<void> {
    await this.userRepo.update(id, { lastLoginAt: new Date() });
  }

  async verifyEmail(id: string): Promise<void> {
    await this.userRepo.update(id, { emailVerified: true });
  }

  async updatePassword(id: string, newPassword: string): Promise<void> {
    const passwordHash = await argon2.hash(newPassword);
    await this.userRepo.update(id, { passwordHash });
    // Invalidate every access token issued with the old password.
    await this.userRepo.increment({ id }, 'tokenVersion', 1);
  }

  async updatePin(id: string, pin: string): Promise<void> {
    const pinHash = await argon2.hash(pin);
    await this.userRepo.update(id, { pinHash });
  }

  async findAll(options: { page: number; limit: number; search?: string }): Promise<{ users: User[]; total: number }> {
    const { page, limit, search } = options;
    const qb = this.userRepo.createQueryBuilder('user');

    if (search) {
      qb.where(
        'user.firstName ILIKE :search OR user.lastName ILIKE :search OR user.email ILIKE :search OR user.phone ILIKE :search',
        { search: `%${search}%` },
      );
    }

    const [users, total] = await qb
      .orderBy('user.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return { users, total };
  }

  async suspend(id: string): Promise<void> {
    await this.userRepo.update(id, { status: UserStatus.SUSPENDED });
  }

  async activate(id: string): Promise<void> {
    await this.userRepo.update(id, { status: UserStatus.ACTIVE });
  }

  async updateRole(id: string, role: UserRole): Promise<void> {
    await this.userRepo.update(id, { role });
  }

  async count(): Promise<number> {
    return this.userRepo.count();
  }

  async countActive(): Promise<number> {
    return this.userRepo.count({ where: { status: UserStatus.ACTIVE } });
  }

  async countSince(date: Date): Promise<number> {
    return this.userRepo
      .createQueryBuilder('user')
      .where('user.createdAt >= :date', { date })
      .getCount();
  }

  async countReferredBy(referrerId: string): Promise<number> {
    return this.userRepo.count({ where: { referredByUserId: referrerId } });
  }

  /** Usernames of the people this user referred, newest first. */
  async findReferredUsers(referrerId: string): Promise<
    Array<{ id: string; username: string; joinedAt: Date; status: UserStatus }>
  > {
    const users = await this.userRepo.find({
      where: { referredByUserId: referrerId },
      select: ['id', 'username', 'referralCode', 'status', 'createdAt'],
      order: { createdAt: 'DESC' },
      take: 100,
    });
    return users.map((user) => ({
      id: user.id,
      username: user.username ?? user.referralCode ?? 'user',
      joinedAt: user.createdAt,
      status: user.status,
    }));
  }
}

function isUniqueViolation(error: unknown, field: string): boolean {
  if (!(error instanceof Error)) return false;
  const asCode = error as { code?: string; driverError?: { code?: string; detail?: string } };
  if (asCode.code !== '23505' && asCode.driverError?.code !== '23505') return false;
  const detail = asCode.driverError?.detail ?? error.message;
  return detail.toLowerCase().includes(field.toLowerCase());
}
