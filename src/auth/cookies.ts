import type { CookieOptions, Response } from 'express';
import type { ConfigService } from '@nestjs/config';

export const ACCESS_TOKEN_COOKIE = 'saurinku_access';
export const REFRESH_TOKEN_COOKIE = 'saurinku_refresh';

const ACCESS_MAX_AGE_MS = 15 * 60 * 1000;
const REFRESH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type SameSite = 'lax' | 'strict' | 'none';

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (key !== name) continue;
    const value = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

function cookieBaseOptions(configService: ConfigService): CookieOptions {
  const environment = configService.get<string>('NODE_ENV', 'development');
  const configured = (configService.get<string>('COOKIE_SAMESITE') ?? '').toLowerCase();
  const sameSite: SameSite =
    configured === 'none' || configured === 'strict' || configured === 'lax'
      ? configured
      : 'lax';
  const domain = configService.get<string>('COOKIE_DOMAIN')?.trim() || undefined;
  // SameSite=None only works over HTTPS, so force Secure for it.
  const secure = environment === 'production' || sameSite === 'none';
  return {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    ...(domain ? { domain } : {}),
  };
}

export function setAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
  configService: ConfigService,
): void {
  const base = cookieBaseOptions(configService);
  res.cookie(ACCESS_TOKEN_COOKIE, tokens.accessToken, { ...base, maxAge: ACCESS_MAX_AGE_MS });
  res.cookie(REFRESH_TOKEN_COOKIE, tokens.refreshToken, { ...base, maxAge: REFRESH_MAX_AGE_MS });
}

export function clearAuthCookies(res: Response, configService: ConfigService): void {
  const base = cookieBaseOptions(configService);
  res.clearCookie(ACCESS_TOKEN_COOKIE, base);
  res.clearCookie(REFRESH_TOKEN_COOKIE, base);
}
