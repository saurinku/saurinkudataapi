import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthService } from '../services/auth.service';
import {
  REFRESH_TOKEN_COOKIE,
  clearAuthCookies,
  readCookie,
  setAuthCookies,
} from '../cookies';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import {
  RegisterDto,
  LoginDto,
  ChangePasswordDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  VerifyEmailDto,
  ResendVerificationDto,
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from '@vtu/validation';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
  ) {}

  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Register and email a verification link' })
  async register(@Body(new ZodValidationPipe(registerSchema)) dto: RegisterDto) {
    const result = await this.authService.register(dto);
    return {
      success: true,
      data: {
        user: {
          id: result.user.id,
          firstName: result.user.firstName,
          lastName: result.user.lastName,
          username: result.user.username,
          email: result.user.email,
          phone: result.user.phone,
          role: result.user.role,
          referralCode: result.user.referralCode,
        },
        verification: result.verification,
      },
    };
  }

  @Post('login')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Login with email and password' })
  async login(
    @Body(new ZodValidationPipe(loginSchema)) dto: LoginDto,
    @Request() req: { ip?: string; headers?: Record<string, string | string[] | undefined> },
    @Res({ passthrough: true }) res: Response,
  ) {
    const header = (name: string): string | undefined => {
      const value = req.headers?.[name];
      return Array.isArray(value) ? value[0] : value;
    };
    // The mobile app sends a ready device label in x-client-device.
    const userAgent = header('x-client-device') || header('user-agent');
    const forwarded = header('x-forwarded-for')?.split(',')[0]?.trim();
    const result = await this.authService.login(dto, forwarded || req.ip, userAgent);
    // The web app uses these httpOnly cookies. The mobile app keeps using tokens.
    setAuthCookies(res, result.tokens, this.configService);
    const user = result.user;
    return {
      success: true,
      data: {
        // Never return password hashes, PIN hashes or token counters.
        user: {
          id: user.id,
          firstName: user.firstName,
          lastName: user.lastName,
          username: user.username,
          email: user.email,
          phone: user.phone,
          role: user.role,
          roles: user.roles,
          status: user.status,
          emailVerified: user.emailVerified,
          phoneVerified: user.phoneVerified,
          referralCode: user.referralCode,
          createdAt: user.createdAt,
        },
        tokens: result.tokens,
      },
    };
  }

  @Post('verify-email')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Verify an email address with the emailed link token' })
  async verifyEmail(@Body(new ZodValidationPipe(verifyEmailSchema)) dto: VerifyEmailDto) {
    const state = await this.authService.verifyEmail(dto.token);
    return { success: true, data: state };
  }

  @Post('verification/resend')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: 'Send a new verification email link' })
  async resendVerification(
    @Body(new ZodValidationPipe(resendVerificationSchema)) dto: ResendVerificationDto,
  ) {
    const verification = await this.authService.resendVerification(dto.email);
    return {
      success: true,
      message: 'If the account needs verification, a new link is on its way.',
      data: { verification },
    };
  }

  @Post('refresh')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Rotate refresh token' })
  async refresh(
    @Body('refreshToken') refreshToken: string | undefined,
    @Request() req: { ip?: string; headers?: Record<string, string | string[] | undefined> },
    @Res({ passthrough: true }) res: Response,
  ) {
    const header = (name: string): string | undefined => {
      const value = req.headers?.[name];
      return Array.isArray(value) ? value[0] : value;
    };
    const cookieHeader = header('cookie');
    const cookieToken = readCookie(
      Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader,
      REFRESH_TOKEN_COOKIE,
    );
    const token = cookieToken || (typeof refreshToken === 'string' ? refreshToken : '');
    const userAgent = header('x-client-device') || header('user-agent');
    const forwarded = header('x-forwarded-for')?.split(',')[0]?.trim();
    const tokens = await this.authService.refreshToken(
      token,
      forwarded || req.ip,
      userAgent,
    );
    setAuthCookies(res, tokens, this.configService);
    return { success: true, data: { tokens } };
  }

  @Post('logout')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Logout (revoke current session and clear login cookies)' })
  async logout(
    @Request()
    req: {
      user?: { id?: string; sessionId?: string };
      headers?: Record<string, string | string[] | undefined>;
    },
    @Res({ passthrough: true }) res: Response,
  ) {
    const header = req.headers?.['cookie'];
    const refreshToken = readCookie(
      Array.isArray(header) ? header[0] : header,
      REFRESH_TOKEN_COOKIE,
    );
    await this.authService.logout(
      req.user?.id ?? '',
      refreshToken ?? undefined,
      req.user?.sessionId,
    );
    clearAuthCookies(res, this.configService);
    return { success: true };
  }

  @Post('forgot-password')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: 'Email a password reset link' })
  async forgotPassword(
    @Body(new ZodValidationPipe(forgotPasswordSchema)) dto: ForgotPasswordDto,
  ) {
    await this.authService.forgotPassword(dto.email);
    return {
      success: true,
      message: 'If the email exists, a reset link has been sent.',
    };
  }

  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Reset password with a valid token' })
  async resetPassword(
    @Body(new ZodValidationPipe(resetPasswordSchema)) dto: ResetPasswordDto,
  ) {
    await this.authService.resetPassword(dto.token, dto.password);
    return { success: true, message: 'Password has been reset. Please log in again.' };
  }

  @Post('change-password')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Change password while logged in' })
  async changePassword(
    @Request() req: { user?: { id?: string } },
    @Body(new ZodValidationPipe(changePasswordSchema)) dto: ChangePasswordDto,
  ) {
    await this.authService.changePassword(req.user?.id ?? '', dto.currentPassword, dto.newPassword);
    return { success: true, message: 'Password changed successfully.' };
  }

  @Get('sessions')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'List my active sessions' })
  async sessions(@Request() req: { user?: { id?: string } }) {
    const sessions = await this.authService.getSessions(req.user?.id ?? '');
    return { success: true, data: sessions };
  }

  @Delete('sessions/:id')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Revoke a session' })
  async revokeSession(
    @Request() req: { user?: { id?: string } },
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.authService.revokeSession(req.user?.id ?? '', id);
    return { success: true };
  }
}
