import { BadRequestException, Injectable } from '@nestjs/common';
import { ServiceType } from '@vtu/types';
import { SettingsService } from '../../settings/services/settings.service';

/**
 * Purchase pricing policy.
 *
 * Every purchase is priced from the aggregator's cost plus the platform's own
 * markup and service fee, so a sale is never fulfilled at cost and the amount a
 * customer pays is decided in exactly one place. Each transaction keeps the
 * quote that priced it (`metadata.pricing`), which makes margin auditable after
 * the fact and lets refunds return exactly what was debited.
 */

/** Services priced by this policy (insurance is priced by its own DB options). */
export const PRICED_SERVICES = [
  ServiceType.AIRTIME,
  ServiceType.DATA,
  ServiceType.CABLE,
  ServiceType.ELECTRICITY,
  ServiceType.EDUCATION,
] as const;

export type PricedService = (typeof PRICED_SERVICES)[number];

/** Every service a customer can buy (insurance is priced from its own DB options). */
export const ALL_SERVICES = [...PRICED_SERVICES, ServiceType.INSURANCE] as const;

/** Networks that carry an airtime provider discount. */
export const AIRTIME_NETWORKS = ['MTN', 'GLO', 'AIRTEL', '9MOBILE'] as const;

const SERVICE_LABELS: Record<string, string> = {
  AIRTIME: 'Airtime',
  DATA: 'Data',
  CABLE: 'Cable TV',
  ELECTRICITY: 'Electricity',
  EDUCATION: 'Education',
  INSURANCE: 'Insurance',
};

export interface ServicePricingRule {
  /**
   * Percentage added on top of the provider's cost price. 0 = sell at cost,
   * negative = sell below cost (e.g. -2 is a 2% discount).
   */
  markupPercent: number;
  /**
   * Flat service fee added to the customer price, in kobo. Negative = a rebate
   * taken off the purchase (e.g. -50_000 is ₦500 off).
   */
  feeKobo: number;
  /** Round the marked-up price up to this multiple of kobo (100 = whole naira). */
  roundUpKobo: number;
}

export interface PricingSettings {
  enabled: boolean;
  default: ServicePricingRule;
  services: Partial<Record<ServiceType, ServicePricingRule>>;
  /**
   * Per-network discount the airtime provider gives off face value, in percent.
   * E.g. 2 means ₦100 airtime costs the platform ₦98. The airtime markup is
   * then applied to that provider cost, so margin = customer price - cost.
   */
  airtimeDiscounts: Record<string, number>;
  /** Per-service visibility for customers. true = shown, false = hidden. */
  visible: Record<string, boolean>;
}

export interface PricingRulePatch {
  markupPercent?: number;
  feeKobo?: number;
  roundUpKobo?: number;
}

export interface PricingSettingsPatch {
  enabled?: boolean;
  default?: PricingRulePatch;
  services?: Record<string, PricingRulePatch>;
  /** Per-network airtime provider discount in percent, e.g. { MTN: 2 }. */
  airtimeDiscounts?: Record<string, number>;
  /** Per-service visibility, e.g. { CABLE: false } hides Cable TV. */
  visible?: Record<string, boolean>;
}

export interface PriceSnapshot {
  version: 1;
  serviceType: ServiceType;
  quantity: number;
  /** What the provider charges us, in kobo. */
  costPrice: number;
  /** Customer price before fee/discount, in kobo. */
  amount: number;
  fee: number;
  discount: number;
  /** What was (or will be) debited from the wallet, in kobo. */
  totalAmount: number;
  /** totalAmount - costPrice, in kobo. */
  margin: number;
  markupPercent: number;
  roundUpKobo: number;
  quotedAt: string;
}

export interface PriceQuote {
  serviceType: ServiceType;
  quantity: number;
  costPrice: number;
  unitCostPrice: number;
  unitSellingPrice: number;
  amount: number;
  fee: number;
  discount: number;
  totalAmount: number;
  margin: number;
  snapshot: PriceSnapshot;
}

export const PRICING_SETTINGS_KEY = 'pricing';

const MAX_MARKUP_PERCENT = 100;
/** -2 sells at a 2% discount off the provider cost; -100 is free. */
const MIN_MARKUP_PERCENT = -100;
const MAX_FEE_KOBO = 1_000_000; // ₦10,000
/** A negative fee is a rebate: -50_000 takes ₦500 off the purchase. */
const MIN_FEE_KOBO = -1_000_000; // -₦10,000
const MAX_ROUNDING_KOBO = 100_000; // ₦1,000
const MAX_AIRTIME_DISCOUNT_PERCENT = 100;

export const DEFAULT_PRICING_SETTINGS: PricingSettings = {
  enabled: true,
  // Pass-through by default: a service is only marked up when a rule says so.
  default: { markupPercent: 0, feeKobo: 0, roundUpKobo: 100 },
  services: {
    [ServiceType.DATA]: { markupPercent: 5, feeKobo: 0, roundUpKobo: 100 },
    [ServiceType.CABLE]: { markupPercent: 3, feeKobo: 0, roundUpKobo: 100 },
    [ServiceType.EDUCATION]: { markupPercent: 5, feeKobo: 0, roundUpKobo: 100 },
  },
  // Airtime costs face value until an admin enters the provider discount.
  airtimeDiscounts: { MTN: 0, GLO: 0, AIRTEL: 0, '9MOBILE': 0 },
  // Every service is shown to customers until an admin hides it.
  visible: Object.fromEntries(ALL_SERVICES.map((service) => [service, true])),
};

/** ₦1,234.50 — for customer-facing messages. */
export function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

@Injectable()
export class PricingService {
  constructor(private readonly settings: SettingsService) {}

  /** Current policy, with any stored/legacy gaps filled from the defaults. */
  async getSettings(): Promise<PricingSettings> {
    const stored = await this.settings.get<PricingSettings>(PRICING_SETTINGS_KEY);
    const storedDefault = (stored?.default ?? {}) as Partial<ServicePricingRule>;
    const storedVisible = (stored?.visible ?? {}) as Record<string, boolean>;
    const visible: Record<string, boolean> = {};
    for (const service of ALL_SERVICES) {
      visible[service] = storedVisible[service] !== false;
    }
    const storedDiscounts = (stored?.airtimeDiscounts ?? {}) as Record<string, unknown>;
    const airtimeDiscounts: Record<string, number> = { ...DEFAULT_PRICING_SETTINGS.airtimeDiscounts };
    for (const network of AIRTIME_NETWORKS) {
      const value = storedDiscounts[network];
      if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= MAX_AIRTIME_DISCOUNT_PERCENT
      ) {
        airtimeDiscounts[network] = value;
      }
    }
    const settings: PricingSettings = {
      enabled:
        typeof stored?.enabled === 'boolean'
          ? stored.enabled
          : DEFAULT_PRICING_SETTINGS.enabled,
      default: normalizeRule(storedDefault, DEFAULT_PRICING_SETTINGS.default),
      services: { ...DEFAULT_PRICING_SETTINGS.services },
      airtimeDiscounts,
      visible,
    };
    for (const [service, rule] of Object.entries(stored?.services ?? {})) {
      if (!isPricedService(service)) continue;
      const base = settings.services[service] ?? settings.default;
      settings.services[service] = normalizeRule(
        (rule ?? {}) as Partial<ServicePricingRule>,
        base,
      );
    }
    return settings;
  }

  /** Read the policy plus the rule that actually applies to each service. */
  async getEffectivePricing(): Promise<{
    settings: PricingSettings;
    effective: Record<string, ServicePricingRule>;
  }> {
    const settings = await this.getSettings();
    const effective: Record<string, ServicePricingRule> = {};
    for (const service of PRICED_SERVICES) {
      effective[service] = this.getRule(settings, service);
    }
    return { settings, effective };
  }

  /** Replace part of the policy; unknown services and bad numbers are rejected. */
  async updateSettings(patch: PricingSettingsPatch): Promise<PricingSettings> {
    const current = await this.getSettings();
    const visible: Record<string, boolean> = { ...current.visible };
    for (const [service, shown] of Object.entries(patch.visible ?? {})) {
      if (!(ALL_SERVICES as readonly string[]).includes(service)) {
        throw new BadRequestException(
          `Unknown service "${service}". Expected one of: ${ALL_SERVICES.join(', ')}`,
        );
      }
      if (typeof shown !== 'boolean') {
        throw new BadRequestException(`visible.${service} must be true or false`);
      }
      visible[service] = shown;
    }
    const next: PricingSettings = {
      enabled:
        typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      default: {
        ...current.default,
        ...this.assertRulePatch(patch.default, 'default'),
      },
      services: { ...current.services },
      airtimeDiscounts: { ...current.airtimeDiscounts },
      visible,
    };
    for (const [network, discount] of Object.entries(patch.airtimeDiscounts ?? {})) {
      const code = network.toUpperCase();
      if (!(AIRTIME_NETWORKS as readonly string[]).includes(code)) {
        throw new BadRequestException(
          `Unknown airtime network "${network}". Expected one of: ${AIRTIME_NETWORKS.join(', ')}`,
        );
      }
      if (
        typeof discount !== 'number' ||
        !Number.isFinite(discount) ||
        discount < 0 ||
        discount > MAX_AIRTIME_DISCOUNT_PERCENT
      ) {
        throw new BadRequestException(
          `airtimeDiscounts.${code} must be a number between 0 and ${MAX_AIRTIME_DISCOUNT_PERCENT}`,
        );
      }
      next.airtimeDiscounts[code] = discount;
    }
    for (const [service, rulePatch] of Object.entries(patch.services ?? {})) {
      if (!isPricedService(service)) {
        throw new BadRequestException(
          `Unknown pricing service "${service}". Expected one of: ${PRICED_SERVICES.join(', ')}`,
        );
      }
      const base = next.services[service] ?? next.default;
      next.services[service] = {
        ...base,
        ...this.assertRulePatch(rulePatch, `services.${service}`),
      };
    }
    await this.settings.set(
      PRICING_SETTINGS_KEY,
      next,
      'Purchase pricing: markup, service fee and rounding per service',
    );
    return next;
  }

  /** True when customers can see and buy the service. */
  async isServiceVisible(service: ServiceType): Promise<boolean> {
    const settings = await this.getSettings();
    return settings.visible[service] !== false;
  }

  /** Refuse a purchase when an admin has hidden the service. */
  async assertServiceVisible(service: ServiceType): Promise<void> {
    if (!(await this.isServiceVisible(service))) {
      throw new BadRequestException(
        `${SERVICE_LABELS[service] ?? service} is not available right now`,
      );
    }
  }

  /** Price a single catalogue item (used by plan/product listings). */
  async getSellingPrice(
    serviceType: ServiceType,
    unitCostKobo: number,
  ): Promise<number> {
    const settings = await this.getSettings();
    const cost = toKobo(unitCostKobo, 'Provider cost');
    return settings.enabled ? applyRule(cost, this.getRule(settings, serviceType)) : cost;
  }

  /**
   * Price one purchase: provider cost in, the wallet charge plus an auditable
   * snapshot out. `amount` is the customer price for the goods, `fee` is the
   * platform charge on top, and `totalAmount` is what must be debited and
   * refunded — never recomputed later.
   */
  async quote(params: {
    serviceType: ServiceType;
    unitCostKobo: number;
    quantity?: number;
    /** Airtime network code; the provider discount is applied to get cost. */
    networkCode?: string;
  }): Promise<PriceQuote> {
    const settings = await this.getSettings();
    if (settings.visible[params.serviceType] === false) {
      throw new BadRequestException(
        `${SERVICE_LABELS[params.serviceType] ?? params.serviceType} is not available right now`,
      );
    }
    const rule = this.getRule(settings, params.serviceType);
    const faceValue = toKobo(params.unitCostKobo, 'Provider cost');
    const unitCostPrice =
      params.serviceType === ServiceType.AIRTIME && settings.enabled && params.networkCode
        ? airtimeProviderCost(
            faceValue,
            settings.airtimeDiscounts[params.networkCode.toUpperCase()] ?? 0,
          )
        : faceValue;
    const quantity = params.quantity ?? 1;
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1000) {
      throw new BadRequestException(
        'Quantity must be a whole number between 1 and 1000',
      );
    }

    const costPrice = unitCostPrice * quantity;
    if (!Number.isSafeInteger(costPrice)) {
      throw new BadRequestException('Provider cost is too large');
    }

    const unitSellingPrice = settings.enabled
      ? applyRule(unitCostPrice, rule)
      : unitCostPrice;
    const amount = unitSellingPrice * quantity;
    const fee = settings.enabled ? rule.feeKobo : 0;
    const discount = 0;
    const totalAmount = amount + fee - discount;
    if (!Number.isSafeInteger(totalAmount) || totalAmount <= 0) {
      throw new BadRequestException('The price for this purchase is invalid');
    }

    const margin = totalAmount - costPrice;
    const snapshot: PriceSnapshot = {
      version: 1,
      serviceType: params.serviceType,
      quantity,
      costPrice,
      amount,
      fee,
      discount,
      totalAmount,
      margin,
      markupPercent: rule.markupPercent,
      roundUpKobo: rule.roundUpKobo,
      quotedAt: new Date().toISOString(),
    };

    return {
      serviceType: params.serviceType,
      quantity,
      costPrice,
      unitCostPrice,
      unitSellingPrice,
      amount,
      fee,
      discount,
      totalAmount,
      margin,
      snapshot,
    };
  }

  /**
   * Refuse to charge a price the customer was not shown. Clients that send the
   * price they quoted get a clear error when the provider's price moved in
   * between listing and purchase instead of being charged the new amount.
   */
  assertQuotedPrice(
    quote: PriceQuote,
    expectedPrice: number | undefined,
    label = 'this purchase',
  ): void {
    if (expectedPrice === undefined) return;
    if (!Number.isInteger(expectedPrice) || expectedPrice <= 0) {
      throw new BadRequestException(
        'expectedPrice must be a positive whole number of kobo',
      );
    }
    if (expectedPrice !== quote.totalAmount) {
      throw new BadRequestException(
        `The price of ${label} changed from ${formatNaira(expectedPrice)} to ${formatNaira(
          quote.totalAmount,
        )}. Please review the new price and try again.`,
      );
    }
  }

  private getRule(settings: PricingSettings, serviceType: ServiceType): ServicePricingRule {
    return settings.services[serviceType] ?? settings.default;
  }

  private assertRulePatch(
    patch: PricingRulePatch | undefined,
    label: string,
  ): PricingRulePatch {
    if (!patch) return {};
    const out: PricingRulePatch = {};
    if (patch.markupPercent !== undefined) {
      if (
        typeof patch.markupPercent !== 'number' ||
        !Number.isFinite(patch.markupPercent) ||
        patch.markupPercent < MIN_MARKUP_PERCENT ||
        patch.markupPercent > MAX_MARKUP_PERCENT
      ) {
        throw new BadRequestException(
          `${label}.markupPercent must be a number between ${MIN_MARKUP_PERCENT} and ${MAX_MARKUP_PERCENT}`,
        );
      }
      out.markupPercent = patch.markupPercent;
    }
    if (patch.feeKobo !== undefined) {
      if (
        !Number.isInteger(patch.feeKobo) ||
        patch.feeKobo < MIN_FEE_KOBO ||
        patch.feeKobo > MAX_FEE_KOBO
      ) {
        throw new BadRequestException(
          `${label}.feeKobo must be a whole number of kobo between ${MIN_FEE_KOBO} and ${MAX_FEE_KOBO}`,
        );
      }
      out.feeKobo = patch.feeKobo;
    }
    if (patch.roundUpKobo !== undefined) {
      if (
        !Number.isInteger(patch.roundUpKobo) ||
        patch.roundUpKobo < 1 ||
        patch.roundUpKobo > MAX_ROUNDING_KOBO
      ) {
        throw new BadRequestException(
          `${label}.roundUpKobo must be a whole number of kobo between 1 and ${MAX_ROUNDING_KOBO}`,
        );
      }
      out.roundUpKobo = patch.roundUpKobo;
    }
    return out;
  }
}

function isPricedService(value: string): value is PricedService {
  return (PRICED_SERVICES as readonly string[]).includes(value);
}

/** Money is whole kobo — never a float, never zero or negative. */
function toKobo(value: unknown, label: string): number {
  const kobo = Math.round(Number(value));
  if (!Number.isFinite(kobo) || kobo <= 0) {
    throw new BadRequestException(`${label} must be greater than zero`);
  }
  if (!Number.isSafeInteger(kobo)) {
    throw new BadRequestException(`${label} is too large`);
  }
  return kobo;
}

/**
 * What the airtime provider charges the platform for a face value, in kobo.
 * With a 2% provider discount, ₦100 airtime costs ₦98. A zero discount keeps
 * the face value as the cost.
 */
export function airtimeProviderCost(faceValueKobo: number, discountPercent: number): number {
  if (!Number.isFinite(discountPercent) || discountPercent <= 0) return faceValueKobo;
  const cost = Math.round(faceValueKobo * (1 - discountPercent / 100));
  return Math.max(1, cost);
}

/**
 * Priced amount after the markup/discount, rounded to the configured step.
 * A zero markup is a pure pass-through (no rounding) so face-value purchases
 * stay exact. Negative markups sell at a discount and are rounded *down*, the
 * mirror of the rounding-up a positive markup gets, so the customer is never
 * charged above the configured discount. The result is always at least 1 kobo.
 */
function applyRule(unitCostKobo: number, rule: ServicePricingRule): number {
  if (rule.markupPercent === 0) return unitCostKobo;
  const marked = unitCostKobo * (1 + rule.markupPercent / 100);
  if (rule.markupPercent > 0) {
    const rounded = Math.ceil(marked / rule.roundUpKobo) * rule.roundUpKobo;
    return Math.max(rounded, unitCostKobo + 1);
  }
  const rounded = Math.floor(marked / rule.roundUpKobo) * rule.roundUpKobo;
  return Math.max(1, rounded);
}

function normalizeRule(
  rule: Partial<ServicePricingRule>,
  fallback: ServicePricingRule,
): ServicePricingRule {
  const markupPercent =
    typeof rule.markupPercent === 'number' &&
    Number.isFinite(rule.markupPercent) &&
    rule.markupPercent >= MIN_MARKUP_PERCENT &&
    rule.markupPercent <= MAX_MARKUP_PERCENT
      ? rule.markupPercent
      : fallback.markupPercent;
  const feeKobo =
    Number.isInteger(rule.feeKobo) &&
    (rule.feeKobo as number) >= MIN_FEE_KOBO &&
    (rule.feeKobo as number) <= MAX_FEE_KOBO
      ? (rule.feeKobo as number)
      : fallback.feeKobo;
  const roundUpKobo =
    Number.isInteger(rule.roundUpKobo) &&
    (rule.roundUpKobo as number) >= 1 &&
    (rule.roundUpKobo as number) <= MAX_ROUNDING_KOBO
      ? (rule.roundUpKobo as number)
      : fallback.roundUpKobo;
  return { markupPercent, feeKobo, roundUpKobo };
}
