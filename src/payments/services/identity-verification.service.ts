import {
  Injectable,
  Logger,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { UsersService } from '../../users/services/users.service';
import { MonnifyClient } from '../providers/monnify.client';
import { isStaffRole } from '../../common/compliance/cbn-wallet-limits';

interface FundingShape {
  provider: 'monnify' | 'paystack' | 'simulated';
  environment: string;
}

export type IdentityCheckerKind = 'simulated' | 'monnify' | 'none';

export interface IdentityCheckStatus {
  available: boolean;
  simulated: boolean;
}

export interface IdentityVerificationResult {
  kycTier: number;
  hasBvn: boolean;
  hasNin: boolean;
  bvnVerified: boolean;
  ninVerified: boolean;
  checker: IdentityCheckerKind;
  failed: string[];
  message: string;
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Convert YYYY-MM-DD to Monnify's DD-MMM-YYYY format. */
function toMonnifyDob(iso: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(day).padStart(2, '0')}-${MONTHS[month - 1]}-${year}`;
}

/** Convert +234XXXXXXXXXX to the local 0XXXXXXXXXX format. */
function toLocalPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) {
    return `0${digits.slice(3)}`;
  }
  if (digits.startsWith('0') && digits.length === 11) return digits;
  if (digits.length === 10) return `0${digits}`;
  return phone;
}

function nameTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Every part of the account name must appear on the identity record. */
function namesMatch(accountName: string, recordName: string): boolean {
  const record = nameTokens(recordName);
  if (record.length === 0) return true; // Provider gave no name; trust its result.
  const account = nameTokens(accountName);
  if (account.length === 0) return true;
  return account.every((token) => record.includes(token));
}

@Injectable()
export class IdentityVerificationService {
  private readonly logger = new Logger(IdentityVerificationService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly monnifyClient: MonnifyClient,
  ) {}

  private get funding(): FundingShape {
    return this.configService.get<FundingShape>('funding')!;
  }

  /**
   * The simulated check is for development only. In production, and for
   * Paystack funding, the check uses Monnify's verification API.
   */
  checkerKind(): IdentityCheckerKind {
    if (this.funding.provider === 'simulated' && this.funding.environment !== 'production') {
      return 'simulated';
    }
    if (this.monnifyClient.isVerificationConfigured()) return 'monnify';
    return 'none';
  }

  status(): IdentityCheckStatus {
    const kind = this.checkerKind();
    return { available: kind !== 'none', simulated: kind === 'simulated' };
  }

  /**
   * Check the supplied BVN or NIN with the provider. The number and date of
   * birth are used for this request only and are never stored. A passed check
   * marks the account as identity-verified.
   */
  async verifyIdentity(
    userId: string,
    input?: {
      identityType?: 'bvn' | 'nin';
      identityNumber?: string;
      dateOfBirth?: string | null;
      fullName?: string | null;
    },
  ): Promise<IdentityVerificationResult> {
    const user = await this.usersService.findByIdWithKycOrFail(userId);
    if (isStaffRole(user.role)) {
      return {
        kycTier: user.kycTier ?? 3,
        hasBvn: false,
        hasNin: false,
        bvnVerified: false,
        ninVerified: false,
        checker: this.checkerKind(),
        failed: [],
        message: 'Staff accounts already have the top tier.',
      };
    }

    const number = input?.identityNumber?.trim();
    if (!number) {
      throw new BadRequestException('Enter your BVN or NIN.');
    }

    const type = input?.identityType ?? 'bvn';
    const dob = input?.dateOfBirth?.trim() || null;
    const suppliedName =
      input?.fullName?.trim() || `${user.firstName} ${user.lastName}`.trim();
    const kind = this.checkerKind();
    if (kind === 'none') {
      throw new ServiceUnavailableException(
        'Identity check is not configured. Contact support.',
      );
    }

    const failed: string[] = [];
    let accepted = false;
    if (kind === 'simulated') {
      accepted = true;
    } else if (type === 'bvn') {
      const monDob = dob ? toMonnifyDob(dob) : null;
      if (!monDob) {
        failed.push('Add your date of birth, then try again.');
      } else {
        const res = await this.monnifyClient.verifyBvn({
          bvn: number,
          name: suppliedName,
          dateOfBirth: monDob,
          mobileNo: toLocalPhone(user.phone),
        });
        if (res.matched) accepted = true;
        else {
          this.logger.warn(`BVN check failed for user ${userId}: ${res.message ?? 'no match'}`);
          failed.push('We could not verify your BVN. Check the number, your name and date of birth.');
        }
      }
    } else {
      const res = await this.monnifyClient.verifyNin(number);
      const recordName = `${res.firstName ?? ''} ${res.lastName ?? ''}`.trim();
      if (res.matched && namesMatch(suppliedName, recordName)) accepted = true;
      else {
        this.logger.warn(`NIN check failed for user ${userId}: ${res.message ?? 'no match'}`);
        failed.push('We could not verify your NIN. Check the number and your name.');
      }
    }

    if (!accepted) {
      throw new BadRequestException(failed.join(' ') || 'Could not verify identity.');
    }

    await this.usersService.markIdentityVerifiedFlag(userId);
    const fresh = await this.usersService.findByIdWithKycOrFail(userId);
    return {
      kycTier: fresh.kycTier ?? 1,
      hasBvn: false,
      hasNin: false,
      bvnVerified: false,
      ninVerified: false,
      checker: kind,
      failed: [],
      message: 'Your identity is verified.',
    };
  }
}
