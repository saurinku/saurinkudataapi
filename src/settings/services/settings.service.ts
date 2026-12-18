import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ServiceType } from '@vtu/types';
import { PlatformSetting } from '../entities/platform-setting.entity';
import { ReferralTrigger } from '../../referrals/entities/referral-award.entity';

export enum ReferralCommissionDuration {
  LIFETIME = 'LIFETIME',
  UNTIL_DATE = 'UNTIL_DATE',
}

/** Services that can earn a referral commission. */
export const COMMISSIONABLE_SERVICES: ServiceType[] = [
  ServiceType.AIRTIME,
  ServiceType.DATA,
  ServiceType.CABLE,
  ServiceType.ELECTRICITY,
  ServiceType.EDUCATION,
  ServiceType.INSURANCE,
];

export interface ReferralCommissionSettings {
  enabled: boolean;
  /** Pay for life, or stop after endDate (inclusive). */
  duration: ReferralCommissionDuration;
  /** YYYY-MM-DD. Required when duration = UNTIL_DATE. */
  endDate: string | null;
  /** Percentage of margin per service. Missing/0 means no commission for that service. */
  services: Partial<Record<ServiceType, number>>;
  /** Skip commissions when the purchase margin is below this amount (kobo). 0 = no minimum. */
  minMarginKobo: number;
  /** Maximum commission per referrer per calendar month (kobo). 0 = no cap. */
  monthlyCapKobo: number;
}

export interface ReferralSettings {
  enabled: boolean;
  /** Bonus paid to the referrer, in kobo. */
  referrerBonusKobo: number;
  /** Optional welcome bonus paid to the new (referred) user, in kobo. 0 = off. */
  refereeBonusKobo: number;
  /** When the bonus is paid. */
  trigger: ReferralTrigger;
  /** Minimum successful purchase amount (kobo) required when trigger = FIRST_PURCHASE. */
  minPurchaseAmountKobo: number;
  /** Ongoing commission on purchases by referred users. */
  commission: ReferralCommissionSettings;
}

export const DEFAULT_REFERRAL_COMMISSION_SETTINGS: ReferralCommissionSettings = {
  enabled: false,
  duration: ReferralCommissionDuration.LIFETIME,
  endDate: null,
  services: {
    [ServiceType.AIRTIME]: 0,
    [ServiceType.DATA]: 0,
    [ServiceType.CABLE]: 0,
    [ServiceType.ELECTRICITY]: 0,
    [ServiceType.EDUCATION]: 0,
    [ServiceType.INSURANCE]: 0,
  },
  minMarginKobo: 0,
  monthlyCapKobo: 0,
};

export const DEFAULT_REFERRAL_SETTINGS: ReferralSettings = {
  enabled: false,
  referrerBonusKobo: 20000, // ₦200
  refereeBonusKobo: 0,
  trigger: ReferralTrigger.FIRST_PURCHASE,
  minPurchaseAmountKobo: 50000, // ₦500
  commission: DEFAULT_REFERRAL_COMMISSION_SETTINGS,
};

export const REFERRAL_SETTINGS_KEY = 'referral_program';

export interface WalletFundingFeeSettings {
  enabled: boolean;
  /** Flat fee in kobo, taken from each funding amount before the wallet is credited. */
  amountKobo: number;
}

export const DEFAULT_WALLET_FUNDING_FEE_SETTINGS: WalletFundingFeeSettings = {
  enabled: false,
  amountKobo: 0,
};

export const WALLET_FUNDING_FEE_KEY = 'wallet_funding_fee';

export interface FundingMethodsSettings {
  /** Reserved (static) bank transfer account (Monnify, needs KYC). */
  bankTransfer: boolean;
  /** Monnify one-time dynamic account number (no KYC). */
  dynamicAccount: boolean;
  /** Admin-issued coupon codes. */
  coupon: boolean;
  /** Hosted card checkout (Paystack) or simulated funding in development. */
  online: boolean;
}

export const DEFAULT_FUNDING_METHODS_SETTINGS: FundingMethodsSettings = {
  bankTransfer: true,
  dynamicAccount: true,
  coupon: true,
  online: true,
};

export const FUNDING_METHODS_KEY = 'funding_methods';

export interface LandingPageSettings {
  mobileAppDownloadUrl: string | null;
  androidDownloadUrl: string | null;
  iosDownloadUrl: string | null;
  showMobileAppSection: boolean;
  heroTitle: string | null;
  heroSubtitle: string | null;
  announcementText: string | null;
  ctaTitle: string | null;
  ctaSubtitle: string | null;
  servicesIntro: string | null;
  faqIntro: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  seoImage: string | null;
}

export interface LandingAnalytics {
  views: number;
  clicks: number;
  signups: number;
}

export const DEFAULT_LANDING_PAGE_SETTINGS: LandingPageSettings = {
  mobileAppDownloadUrl: null,
  androidDownloadUrl: null,
  iosDownloadUrl: null,
  showMobileAppSection: false,
  heroTitle: null,
  heroSubtitle: null,
  announcementText: null,
  ctaTitle: null,
  ctaSubtitle: null,
  servicesIntro: null,
  faqIntro: null,
  seoTitle: null,
  seoDescription: null,
  seoImage: null,
};

export const LANDING_PAGE_KEY = 'landing_page';
export const LANDING_ANALYTICS_KEY = 'landing_analytics';

/**
 * Global key-value settings store. Cached in memory; admin updates
 * invalidate the cache so changes apply immediately on all instances
 * behind the same process (spec §98 feature flags, §26 configurable pricing).
 */
const SETTINGS_CACHE_TTL_MS = 10_000;

@Injectable()
export class SettingsService {
  private cache = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(
    @InjectRepository(PlatformSetting)
    private readonly settingRepo: Repository<PlatformSetting>,
  ) {}

  async getReferralSettings(): Promise<ReferralSettings> {
    const stored = await this.get<ReferralSettings>(REFERRAL_SETTINGS_KEY);
    const storedCommission: Partial<ReferralCommissionSettings> = stored?.commission ?? {};
    return {
      ...DEFAULT_REFERRAL_SETTINGS,
      ...stored,
      commission: {
        ...DEFAULT_REFERRAL_COMMISSION_SETTINGS,
        ...storedCommission,
        services: {
          ...DEFAULT_REFERRAL_COMMISSION_SETTINGS.services,
          ...(storedCommission.services ?? {}),
        },
      },
    };
  }

  async updateReferralSettings(
    patch: Partial<Omit<ReferralSettings, 'commission'>> & {
      commission?: Partial<ReferralCommissionSettings>;
    },
  ): Promise<ReferralSettings> {
    const current = await this.getReferralSettings();
    const next: ReferralSettings = {
      ...current,
      ...patch,
      commission: {
        ...current.commission,
        ...(patch.commission ?? {}),
        services: {
          ...current.commission.services,
          ...(patch.commission?.services ?? {}),
        },
      },
    };
    await this.set(REFERRAL_SETTINGS_KEY, next);
    return next;
  }

  async getWalletFundingFee(): Promise<WalletFundingFeeSettings> {
    const stored = await this.get<Partial<WalletFundingFeeSettings>>(WALLET_FUNDING_FEE_KEY);
    const amount = Number(stored?.amountKobo ?? 0);
    return {
      enabled: stored?.enabled === true,
      amountKobo: Number.isFinite(amount) && amount > 0 ? Math.round(amount) : 0,
    };
  }

  async updateWalletFundingFee(
    patch: Partial<WalletFundingFeeSettings>,
  ): Promise<WalletFundingFeeSettings> {
    const current = await this.getWalletFundingFee();
    const amount = patch.amountKobo !== undefined ? Number(patch.amountKobo) : current.amountKobo;
    const next: WalletFundingFeeSettings = {
      enabled: patch.enabled ?? current.enabled,
      amountKobo: Number.isFinite(amount) && amount > 0 ? Math.round(amount) : 0,
    };
    await this.set(WALLET_FUNDING_FEE_KEY, next, 'Wallet funding platform fee');
    return next;
  }

  async getLandingSettings(): Promise<LandingPageSettings> {
    const stored = await this.get<Partial<LandingPageSettings>>(LANDING_PAGE_KEY);
    const clean = (value: unknown): string | null => {
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      return trimmed ? trimmed : null;
    };
    return {
      mobileAppDownloadUrl: clean(stored?.mobileAppDownloadUrl),
      androidDownloadUrl: clean(stored?.androidDownloadUrl),
      iosDownloadUrl: clean(stored?.iosDownloadUrl),
      showMobileAppSection: stored?.showMobileAppSection === true,
      heroTitle: clean(stored?.heroTitle),
      heroSubtitle: clean(stored?.heroSubtitle),
      announcementText: clean(stored?.announcementText),
      ctaTitle: clean(stored?.ctaTitle),
      ctaSubtitle: clean(stored?.ctaSubtitle),
      servicesIntro: clean(stored?.servicesIntro),
      faqIntro: clean(stored?.faqIntro),
      seoTitle: clean(stored?.seoTitle),
      seoDescription: clean(stored?.seoDescription),
      seoImage: clean(stored?.seoImage),
    };
  }

  async updateLandingSettings(
    patch: Partial<LandingPageSettings>,
  ): Promise<LandingPageSettings> {
    const current = await this.getLandingSettings();
    const clean = (value: unknown, fallback: string | null): string | null => {
      if (value === undefined) return fallback;
      if (value === null) return null;
      if (typeof value !== 'string') return fallback;
      const trimmed = value.trim();
      return trimmed ? trimmed : null;
    };
    const next: LandingPageSettings = {
      mobileAppDownloadUrl: clean(patch.mobileAppDownloadUrl, current.mobileAppDownloadUrl),
      androidDownloadUrl: clean(patch.androidDownloadUrl, current.androidDownloadUrl),
      iosDownloadUrl: clean(patch.iosDownloadUrl, current.iosDownloadUrl),
      showMobileAppSection:
        patch.showMobileAppSection !== undefined
          ? patch.showMobileAppSection === true
          : current.showMobileAppSection,
      heroTitle: clean(patch.heroTitle, current.heroTitle),
      heroSubtitle: clean(patch.heroSubtitle, current.heroSubtitle),
      announcementText: clean(patch.announcementText, current.announcementText),
      ctaTitle: clean(patch.ctaTitle, current.ctaTitle),
      ctaSubtitle: clean(patch.ctaSubtitle, current.ctaSubtitle),
      servicesIntro: clean(patch.servicesIntro, current.servicesIntro),
      faqIntro: clean(patch.faqIntro, current.faqIntro),
      seoTitle: clean(patch.seoTitle, current.seoTitle),
      seoDescription: clean(patch.seoDescription, current.seoDescription),
      seoImage: clean(patch.seoImage, current.seoImage),
    };
    await this.set(LANDING_PAGE_KEY, next, 'Landing page settings');
    return next;
  }

  async getLandingAnalytics(): Promise<LandingAnalytics> {
    const stored = await this.get<Partial<LandingAnalytics>>(LANDING_ANALYTICS_KEY);
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
    return {
      views: num(stored?.views),
      clicks: num(stored?.clicks),
      signups: num(stored?.signups),
    };
  }

  async trackLandingEvent(event: 'view' | 'click' | 'signup'): Promise<LandingAnalytics> {
    const current = await this.getLandingAnalytics();
    if (event === 'view') current.views += 1;
    if (event === 'click') current.clicks += 1;
    if (event === 'signup') current.signups += 1;
    await this.set(LANDING_ANALYTICS_KEY, current, 'Landing page analytics');
    return current;
  }

  async getFundingMethods(): Promise<FundingMethodsSettings> {
    const stored = await this.get<Partial<FundingMethodsSettings>>(FUNDING_METHODS_KEY);
    return {
      bankTransfer: stored?.bankTransfer ?? DEFAULT_FUNDING_METHODS_SETTINGS.bankTransfer,
      dynamicAccount: stored?.dynamicAccount ?? DEFAULT_FUNDING_METHODS_SETTINGS.dynamicAccount,
      coupon: stored?.coupon ?? DEFAULT_FUNDING_METHODS_SETTINGS.coupon,
      online: stored?.online ?? DEFAULT_FUNDING_METHODS_SETTINGS.online,
    };
  }

  async updateFundingMethods(
    patch: Partial<FundingMethodsSettings>,
  ): Promise<FundingMethodsSettings> {
    const current = await this.getFundingMethods();
    const next: FundingMethodsSettings = {
      bankTransfer: patch.bankTransfer ?? current.bankTransfer,
      dynamicAccount: patch.dynamicAccount ?? current.dynamicAccount,
      coupon: patch.coupon ?? current.coupon,
      online: patch.online ?? current.online,
    };
    await this.set(FUNDING_METHODS_KEY, next, 'Wallet funding methods on/off');
    return next;
  }

  async get<T>(key: string): Promise<T | null> {
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value as T;
    const row = await this.settingRepo.findOne({ where: { key } });
    const value = row ? (row.value as T) : null;
    if (row) {
      this.cache.set(key, { value, expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS });
    }
    return value;
  }

  async set(key: string, value: unknown, description?: string): Promise<void> {
    const row = await this.settingRepo.findOne({ where: { key } });
    if (row) {
      row.value = value;
      if (description !== undefined) row.description = description;
      await this.settingRepo.save(row);
    } else {
      const created = this.settingRepo.create({ key, value, description: description ?? null });
      await this.settingRepo.save(created);
    }
    this.cache.set(key, { value, expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS });
  }

  /** Test helper / admin reset. */
  clearCache(): void {
    this.cache.clear();
  }
}
