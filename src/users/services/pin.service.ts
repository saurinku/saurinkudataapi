import { Injectable, BadRequestException, ForbiddenException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { UsersService } from './users.service';

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

@Injectable()
export class PinService {
  constructor(private readonly usersService: UsersService) {}

  async setPin(userId: string, pin: string, currentPassword: string): Promise<void> {
    const user = await this.usersService.findByIdWithSecrets(userId);
    if (!user) throw new ForbiddenException('User not found');

    if (user.pinHash) {
      throw new BadRequestException('Transaction PIN already set — use change PIN instead');
    }

    const passwordValid = await argon2.verify(user.passwordHash, currentPassword).catch(() => false);
    if (!passwordValid) {
      // 403, not 401: a wrong PIN/password is a request-credential error, not a
      // dead session — 401 would make the client logout flow fire.
      throw new ForbiddenException('Incorrect account password');
    }

    await this.usersService.updatePin(userId, pin);
    await this.usersService.resetPinAttempts(userId);
  }

  async changePin(userId: string, currentPin: string, newPin: string): Promise<void> {
    await this.verifyPin(userId, currentPin);
    await this.usersService.updatePin(userId, newPin);
    await this.usersService.resetPinAttempts(userId);
  }

  /**
   * Verifies the user's transaction PIN with attempt counting and temporary lockout.
   * Safe to call before any money movement.
   */
  async verifyPin(userId: string, pin: string): Promise<void> {
    const user = await this.usersService.findByIdWithSecrets(userId);
    if (!user) throw new ForbiddenException('User not found');

    if (!user.pinHash) {
      throw new BadRequestException('Transaction PIN not set. Set it in your profile before making purchases.');
    }

    if (user.pinLockedUntil && user.pinLockedUntil > new Date()) {
      throw new ForbiddenException('PIN temporarily locked due to failed attempts. Try again later.');
    }

    const pinValid = await argon2.verify(user.pinHash, pin).catch(() => false);
    if (!pinValid) {
      await this.usersService.incrementPinAttempts(userId);
      const attempts = user.pinAttempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        const lockedUntil = new Date(Date.now() + LOCK_MINUTES * 60 * 1000);
        await this.usersService.lockPin(userId, lockedUntil);
        throw new ForbiddenException(`Too many failed PIN attempts. PIN locked for ${LOCK_MINUTES} minutes.`);
      }
      // 403, not 401: a wrong PIN is a request-credential error, not a dead
      // session — returning 401 here made clients log the user out.
      throw new ForbiddenException('Invalid transaction PIN');
    }

    await this.usersService.resetPinAttempts(userId);
  }
}
