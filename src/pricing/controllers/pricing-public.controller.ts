import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AIRTIME_NETWORKS,
  PricingService,
  type ServicePricingRule,
} from '../services/pricing.service';

/**
 * Customer-facing pricing notice.
 *
 * The effective rule per service is published (plus the fee on its own for
 * callers that only want that): the pages that take a free-form amount
 * (airtime, electricity) show what the wallet will actually be charged, which
 * depends on the markup/discount as well as the flat fee. A zeroed rule means
 * the customer pays exactly what they typed.
 */
@ApiTags('Pricing')
@Controller('pricing')
export class PricingPublicController {
  constructor(private readonly pricing: PricingService) {}

  @Get('fees')
  @ApiOperation({
    summary: 'Effective pricing rule, flat fee and visibility per service (customer)',
    description:
      'rules[SERVICE] is the markup percent, flat fee and rounding step applied to the amount for that service; fees[SERVICE] is just the flat fee in kobo; services[SERVICE] is false when an admin has hidden that service. A zeroed rule means the price is a pass-through.',
  })
  async getFees() {
    const { settings, effective } = await this.pricing.getEffectivePricing();
    const fees: Record<string, number> = {};
    const rules: Record<string, ServicePricingRule> = {};
    for (const [service, rule] of Object.entries(effective)) {
      // With the policy switched off the customer pays the amount as entered.
      rules[service] = settings.enabled
        ? {
            markupPercent: rule.markupPercent,
            feeKobo: rule.feeKobo,
            roundUpKobo: rule.roundUpKobo,
          }
        : { markupPercent: 0, feeKobo: 0, roundUpKobo: rule.roundUpKobo };
      fees[service] = rules[service].feeKobo;
    }
    // Per-network airtime provider discount: the airtime page uses it to show
    // the provider cost and the marked-up amount to pay.
    const airtimeDiscounts: Record<string, number> = {};
    for (const network of AIRTIME_NETWORKS) {
      airtimeDiscounts[network] = settings.enabled ? (settings.airtimeDiscounts[network] ?? 0) : 0;
    }
    return { success: true, data: { fees, rules, airtimeDiscounts, services: settings.visible } };
  }
}
