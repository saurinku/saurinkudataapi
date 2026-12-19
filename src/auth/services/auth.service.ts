import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Redis from 'ioredis';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { User } from '../../users/entities/user.entity';
import { UserSession } from '../../users/entities/user-session.entity';
import { PasswordResetToken } from '../entities/password-reset-token.entity';
import { VerificationToken } from '../entities/verification-token.entity';
import { UsersService } from '../../users/services/users.service';
import { WalletsService } from '../../wallets/services/wallets.service';
import { EmailerService } from '../../common/services/emailer.service';
import { RegisterDto, LoginDto } from '@vtu/validation';
import { UserStatus } from '@vtu/types';
import { rolesOf } from '../../users/user-roles';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

/** What happened when a verification code/link was issued. */
export interface VerificationDispatch {
  emailSent: boolean;
}

/** Public state of the verification steps for one account. */
export interface VerificationState {
  email: string;
  status: UserStatus;
  emailVerified: boolean;
  phoneVerified: boolean;
  activated: boolean;
}

const VERIFICATION_TTL_MS = 30 * 60 * 1000;
const RESEND_WAIT_MS = 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_FAIL_WINDOW_SECONDS = 15 * 60;
const LOGIN_LOCK_SECONDS = 15 * 60;

@Injectable()
export class AuthService implements OnModuleDestroy {
  private readonly logger = new Logger(AuthService.name);
  private readonly redis: Redis;

  constructor(
    @InjectRepository(UserSession)
    private readonly sessionRepo: Repository<UserSession>,
    @InjectRepository(PasswordResetToken)
    private readonly resetTokenRepo: Repository<PasswordResetToken>,
    @InjectRepository(VerificationToken)
    private readonly verificationRepo: Repository<VerificationToken>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly walletsService: WalletsService,
    private readonly emailer: EmailerService,
    private readonly eventEmitter: EventEmitter2,
  ) {
    // Shared failed-login counters, so the lockout works across API servers.
    this.redis = new Redis(configService.get<string>('REDIS_URL', 'redis://localhost:6379'), {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    this.redis.on('error', () => undefined);
  }

  async onModuleDestroy(): Promise<void> {
    try {
      this.redis.disconnect();
    } catch {
      // Ignore shutdown errors.
    }
  }

  /**
   * Creates the account and emails a verification link. No session is issued:
   * the user opens the link, which replaces admin approval.
   */
  async register(dto: RegisterDto): Promise<{ user: User; verification: VerificationDispatch }> {
    const user = await this.usersService.create(dto);
    await this.walletsService.create(user.id);

    // No referral bonus here. It is paid only after the email is verified
    // (see emitVerified), so unverified sign-ups earn nothing.
    const verification = await this.issueVerification(user);
    return { user, verification };
  }

  async login(
    dto: LoginDto,
    ip?: string,
    userAgent?: string,
  ): Promise<{ user: User; tokens: TokenPair }> {
    const email = dto.email.trim().toLowerCase();
    if (await this.isLoginLocked(email)) {
      throw new UnauthorizedException(
        'Too many failed sign-in attempts. Try again in a few minutes.',
      );
    }
    const user = await this.usersService.findByEmail(email);
    if (!user) {
      await this.recordFailedLogin(email);
      throw new UnauthorizedException('Invalid email or password');
    }
    const passwordValid = await argon2.verify(user.passwordHash, dto.password).catch(() => false);
    if (!passwordValid) {
      await this.recordFailedLogin(email);
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.status === UserStatus.SUSPENDED)
      throw new UnauthorizedException('Account has been suspended');
    if (user.status === UserStatus.PENDING_VERIFICATION)
      throw new ForbiddenException(
        'Your account is not verified yet. Open the verification link we emailed you.',
      );
    await this.clearFailedLogins(email);
    await this.usersService.updateLastLogin(user.id);
    const tokens = await this.generateTokens(user);
    await this.createSession(user.id, tokens.refreshToken, ip, userAgent);
    return { user, tokens };
  }

  /** Sends a fresh email link. Rate-limited per account. */
  async resendVerification(email: string): Promise<VerificationDispatch> {
    const user = await this.usersService.findByEmail(email);
    if (!user) {
      // Never reveal whether an account exists.
      return { emailSent: false };
    }
    if (user.status === UserStatus.SUSPENDED)
      throw new ForbiddenException('Account has been suspended');
    if (user.emailVerified) {
      throw new BadRequestException('This account is already verified. Sign in instead.');
    }

    const last = await this.latestVerification(user.id);
    if (last && Date.now() - last.createdAt.getTime() < RESEND_WAIT_MS) {
      throw new BadRequestException('Please wait a minute before you ask for a new code.');
    }

    return this.issueVerification(user);
  }

  /** Consumes the email link and confirms the email address. */
  async verifyEmail(token: string): Promise<VerificationState> {
    const [tokenId, secret] = token.split('.');
    if (!tokenId || !secret) throw new BadRequestException('This verification link is not valid');

    const record = await this.verificationRepo.findOne({ where: { id: tokenId } });
    if (!record) throw new BadRequestException('This verification link is not valid');
    if (record.expiresAt < new Date())
      throw new BadRequestException('This link has expired. Send a new code and try again.');

    const valid = await argon2.verify(record.emailTokenHash, secret).catch(() => false);
    if (!valid) throw new BadRequestException('This verification link is not valid');

    if (record.emailVerifiedAt) {
      throw new BadRequestException('This verification link has already been used.');
    }
    const user = await this.usersService.findById(record.userId);
    if (user?.emailVerified) {
      throw new BadRequestException('This verification link has already been used.');
    }

    // Atomic guard: only the first use of the link succeeds.
    const claim = await this.verificationRepo.update(
      { id: record.id, emailVerifiedAt: IsNull() },
      { emailVerifiedAt: new Date() },
    );
    if (!claim.affected) {
      throw new BadRequestException('This verification link has already been used.');
    }
    // Nullify every other verification link for this account.
    await this.verificationRepo
      .createQueryBuilder()
      .update(VerificationToken)
      .set({ emailVerifiedAt: new Date() })
      .where('userId = :userId AND "emailVerifiedAt" IS NULL', { userId: record.userId })
      .execute();
    await this.usersService.verifyEmail(record.userId);
    this.emitVerified(record.userId);

    return this.settle(record.userId);
  }

  async refreshToken(
    refreshToken: string,
    ip?: string,
    userAgent?: string,
  ): Promise<TokenPair> {
    try {
      const payload = this.jwtService.verify(refreshToken, {
        secret: this.configService.get<string>('JWT_REFRESH_SECRET', 'dev-refresh-secret'),
      });
      const sessions = await this.sessionRepo.find({
        where: { userId: payload.sub },
        select: ['id', 'refreshTokenHash', 'expiresAt', 'revokedAt', 'userAgent'],
      });
      let validSession: UserSession | null = null;
      for (const session of sessions) {
        if (
          !session.revokedAt &&
          session.expiresAt > new Date() &&
          (await argon2.verify(session.refreshTokenHash, refreshToken))
        ) {
          validSession = session;
          break;
        }
      }
      if (!validSession) throw new UnauthorizedException('Invalid refresh token');
      const user = await this.usersService.findById(payload.sub);
      if (!user || user.status !== UserStatus.ACTIVE)
        throw new UnauthorizedException('User not active');
      // Tokens signed before a password or role change must not be refreshed.
      if ((payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
        throw new UnauthorizedException('Your credentials changed. Sign in again.');
      }
      const tokens = await this.generateTokens(user);
      // Rotate the refresh token in place so the same session row (and device
      // label) is reused instead of creating a new "Unknown device" row.
      validSession.refreshTokenHash = await argon2.hash(tokens.refreshToken);
      validSession.expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      if (ip) validSession.ipAddress = ip;
      if (userAgent) validSession.userAgent = userAgent;
      validSession.revokedAt = null;
      await this.sessionRepo.save(validSession);
      return tokens;
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }
  }

  async logout(userId: string, refreshToken?: string): Promise<void> {
    if (refreshToken) {
      const sessions = await this.sessionRepo.find({
        where: { userId },
        select: ['id', 'refreshTokenHash'],
      });
      for (const session of sessions) {
        if (await argon2.verify(session.refreshTokenHash, refreshToken)) {
          session.revokedAt = new Date();
          await this.sessionRepo.save(session);
          break;
        }
      }
    } else {
      await this.sessionRepo
        .createQueryBuilder()
        .update(UserSession)
        .set({ revokedAt: new Date() })
        .where('userId = :userId AND "revokedAt" IS NULL', { userId })
        .execute();
    }
  }

  async getSessions(userId: string): Promise<UserSession[]> {
    return this.sessionRepo
      .createQueryBuilder('session')
      .where('session.userId = :userId AND session."revokedAt" IS NULL', { userId })
      .orderBy('session.createdAt', 'DESC')
      .getMany();
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    await this.sessionRepo
      .createQueryBuilder()
      .update(UserSession)
      .set({ revokedAt: new Date() })
      .where('id = :sessionId AND userId = :userId AND "revokedAt" IS NULL', {
        sessionId,
        userId,
      })
      .execute();
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const user = await this.usersService.findByIdWithSecrets(userId);
    // 403, not 401: these are request-credential errors on an authenticated
    // endpoint — 401 makes the client treat them as an expired session.
    if (!user) throw new ForbiddenException('User not found');
    const valid = await argon2.verify(user.passwordHash, currentPassword).catch(() => false);
    if (!valid) throw new ForbiddenException('Current password is incorrect');
    await this.usersService.updatePassword(userId, newPassword);
    // Sign out every session after a password change.
    await this.sessionRepo
      .createQueryBuilder()
      .update(UserSession)
      .set({ revokedAt: new Date() })
      .where('userId = :userId AND "revokedAt" IS NULL', { userId })
      .execute();
  }

  /**
   * Always succeeds externally — never reveals whether the email exists.
   * Returns the reset link so the controller can expose it in development.
   */
  async forgotPassword(email: string): Promise<void> {
    const user = await this.usersService.findByEmail(email);
    if (!user) return;

    const tokenId = crypto.randomUUID();
    const secret = crypto.randomBytes(32).toString('hex');
    const tokenHash = await argon2.hash(secret);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes

    await this.resetTokenRepo.save(
      this.resetTokenRepo.create({ id: tokenId, userId: user.id, tokenHash, expiresAt }),
    );

    const resetUrl = `${this.frontendUrl()}/reset-password?token=${tokenId}.${secret}`;

    await this.emailer.send({
      to: user.email,
      subject: 'Reset your SaurinkuData password',
      body:
        `Hi ${user.firstName},\n\n` +
        'We received a request to reset your password. Open this link to choose a new one:\n\n' +
        `${resetUrl}\n\n` +
        'The link works once and expires in 30 minutes. If you did not ask for this, ignore this email — your password stays the same.',
    });
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    const [tokenId, secret] = token.split('.');
    if (!tokenId || !secret) throw new BadRequestException('Invalid reset token');

    const record = await this.resetTokenRepo.findOne({ where: { id: tokenId } });
    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    const valid = await argon2.verify(record.tokenHash, secret).catch(() => false);
    if (!valid) throw new BadRequestException('Invalid or expired reset token');

    // Atomic guard: only the first use of the link succeeds.
    const claim = await this.resetTokenRepo.update(
      { id: record.id, usedAt: IsNull() },
      { usedAt: new Date() },
    );
    if (!claim.affected) throw new BadRequestException('Invalid or expired reset token');
    // Nullify every other reset link for this account.
    await this.resetTokenRepo
      .createQueryBuilder()
      .update(PasswordResetToken)
      .set({ usedAt: new Date() })
      .where('userId = :userId AND "usedAt" IS NULL', { userId: record.userId })
      .execute();
    await this.usersService.updatePassword(record.userId, newPassword);

    // Opening the link proved control of the mailbox, so the email is verified.
    await this.usersService.verifyEmail(record.userId);
    this.emitVerified(record.userId);
    await this.settle(record.userId);

    // Security: log out every session after a password reset
    await this.sessionRepo
      .createQueryBuilder()
      .update(UserSession)
      .set({ revokedAt: new Date() })
      .where('userId = :userId AND "revokedAt" IS NULL', { userId: record.userId })
      .execute();
  }

  // ── verification helpers ──────────────────────────────────────────────

  private async issueVerification(user: User): Promise<VerificationDispatch> {
    const tokenId = crypto.randomUUID();
    const emailSecret = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + VERIFICATION_TTL_MS);

    await this.verificationRepo.save(
      this.verificationRepo.create({
        id: tokenId,
        userId: user.id,
        emailTokenHash: await argon2.hash(emailSecret),
        expiresAt,
      }),
    );

    const emailUrl = `${this.frontendUrl()}/verify?token=${tokenId}.${emailSecret}`;

    const emailSent = await this.emailer.send({
      to: user.email,
      subject: 'Verify your SaurinkuData account',
      body:
        `Hi ${user.firstName},\n\n` +
        'One step left. Open this link to verify your email address:\n\n' +
        `${emailUrl}\n\n` +
        'The link works once and expires in 30 minutes. Your account becomes active when you open it.',
    });

    if (!emailSent) this.logger.warn(`Verification email to ${user.email} was not delivered`);

    return {
      emailSent,
    };
  }

  private async latestVerification(userId: string): Promise<VerificationToken | null> {
    return this.verificationRepo.findOne({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  /** Activates the account once the email address is verified. */
  /**
   * Fires when a user proves control of their email. The referral programme
   * pays the sign-up bonus here, not at registration. Never blocks the flow.
   */
  private emitVerified(userId: string): void {
    this.eventEmitter.emit('user.verified', { userId });
  }

  private async settle(userId: string): Promise<VerificationState> {
    const user = await this.usersService.findByIdOrFail(userId);

    let status = user.status;
    if (user.emailVerified && user.status === UserStatus.PENDING_VERIFICATION) {
      await this.usersService.activate(user.id);
      status = UserStatus.ACTIVE;
    }

    return {
      email: user.email,
      status,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
      activated: status === UserStatus.ACTIVE,
    };
  }

  private loginFailKey(email: string): string {
    return `auth:login:fail:${email}`;
  }

  private loginLockKey(email: string): string {
    return `auth:login:lock:${email}`;
  }

  private async isLoginLocked(email: string): Promise<boolean> {
    try {
      return (await this.redis.exists(this.loginLockKey(email))) === 1;
    } catch {
      // Redis down: the per-IP rate limit still applies.
      return false;
    }
  }

  private async recordFailedLogin(email: string): Promise<void> {
    try {
      const fails = await this.redis.incr(this.loginFailKey(email));
      if (fails === 1) {
        await this.redis.expire(this.loginFailKey(email), LOGIN_FAIL_WINDOW_SECONDS);
      }
      if (fails >= LOGIN_MAX_FAILURES) {
        await this.redis.set(this.loginLockKey(email), '1', 'EX', LOGIN_LOCK_SECONDS);
        await this.redis.del(this.loginFailKey(email));
      }
    } catch {
      // Redis down: the per-IP rate limit still applies.
    }
  }

  private async clearFailedLogins(email: string): Promise<void> {
    try {
      await this.redis.del(this.loginFailKey(email));
    } catch {
      // Ignore Redis errors on a successful login.
    }
  }

  private frontendUrl(): string {
    return this.configService.get<string>('FRONTEND_URL', 'http://localhost:3001').replace(/\/$/, '');
  }

  private async generateTokens(user: User): Promise<TokenPair> {
    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      roles: rolesOf(user),
      tv: user.tokenVersion ?? 0,
    };
    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRATION', '15m'),
    });
    const refreshToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('JWT_REFRESH_SECRET', 'dev-refresh-secret'),
      expiresIn: this.configService.get<string>('JWT_REFRESH_EXPIRATION', '7d'),
    });
    return { accessToken, refreshToken };
  }

  private async createSession(
    userId: string,
    refreshToken: string,
    ip?: string,
    userAgent?: string,
  ): Promise<void> {
    const refreshTokenHash = await argon2.hash(refreshToken);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    // Reuse the existing session for the same device instead of adding a new
    // row every time the user signs in from that device.
    if (userAgent) {
      const existing = await this.sessionRepo.findOne({
        where: { userId, userAgent, revokedAt: IsNull() },
      });
      if (existing && existing.expiresAt > new Date()) {
        existing.refreshTokenHash = refreshTokenHash;
        existing.expiresAt = expiresAt;
        existing.ipAddress = ip || existing.ipAddress;
        await this.sessionRepo.save(existing);
        return;
      }
    }

    const session = this.sessionRepo.create({
      userId,
      refreshTokenHash,
      ipAddress: ip || null,
      userAgent: userAgent || null,
      expiresAt,
    });
    await this.sessionRepo.save(session);
  }
}
