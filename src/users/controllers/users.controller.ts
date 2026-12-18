import { Controller, Get, Post, Body, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { UsersService } from '../services/users.service';
import { PinService } from '../services/pin.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import {
  setTransactionPinSchema,
  changeTransactionPinSchema,
  SetTransactionPinDto,
  ChangeTransactionPinDto,
} from '@vtu/validation';
import { User } from '../entities/user.entity';
import { rolesOf } from '../user-roles';

@ApiTags('Users')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly pinService: PinService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'Get current user profile' })
  async getMe(@CurrentUser('id') userId: string) {
    const user = await this.usersService.findByIdWithKycOrFail(userId);
    return {
      success: true,
      data: this.sanitize(user),
    };
  }

  @Post('me/transaction-pin')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Set transaction PIN (requires account password)' })
  async setPin(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(setTransactionPinSchema)) dto: SetTransactionPinDto,
  ) {
    await this.pinService.setPin(userId, dto.pin, dto.currentPassword);
    return { success: true, message: 'Transaction PIN set' };
  }

  @Post('me/transaction-pin/change')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Change transaction PIN (requires current PIN)' })
  async changePin(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(changeTransactionPinSchema)) dto: ChangeTransactionPinDto,
  ) {
    await this.pinService.changePin(userId, dto.currentPin, dto.newPin);
    return { success: true, message: 'Transaction PIN changed' };
  }

  @Get('me/transaction-pin/status')
  @ApiOperation({ summary: 'Check whether a transaction PIN is set' })
  async pinStatus(@CurrentUser('id') userId: string) {
    const user = await this.usersService.findByIdWithSecrets(userId);
    return { success: true, data: { pinSet: !!user?.pinHash } };
  }

  private sanitize(user: User) {
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      username: user.username,
      email: user.email,
      phone: user.phone,
      role: user.role,
      roles: rolesOf(user),
      status: user.status,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
      referralCode: user.referralCode,
      kycTier: user.kycTier ?? 1,
      identityVerified: !!user.identityVerified,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }
}
