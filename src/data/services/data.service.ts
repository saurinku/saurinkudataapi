import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { WalletsService } from '../../wallets/services/wallets.service';
import { RefundsService } from '../../wallets/services/refunds.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { IdempotencyService } from '../../idempotency/services/idempotency.service';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { PinService } from '../../users/services/pin.service';
import { PricingService } from '../../pricing/services/pricing.service';
import { SettlementWaiter } from '../../reconciliation/services/settlement-waiter.service';
import { DataPurchaseDto } from '@vtu/validation';
import { ServiceType, TransactionStatus, LedgerEntryType } from '@vtu/types';

interface ProviderCataloguePlan {
  id?: string;
  name?: string;
  price?: number | string;
  sellingPrice?: number | string;
  validity?: string;
  duration?: string;
  volume?: string;
  planType?: string;
  providerPlanId?: string;
  [key: string]: unknown;
}

/** Read the data plan type (SME, Gifting, Corporate) from a plan name. */
function detectPlanType(text: string): string {
  const value = text.toLowerCase();
  if (/\bsme\b/.test(value)) return 'SME';
  if (/\bc\.?g\b|\bcorporate\s*gifting\b/.test(value)) return 'Corporate Gifting';
  if (/\bgifting\b/.test(value)) return 'Gifting';
  if (/\bcorporate\b/.test(value)) return 'Corporate';
  return '';
}

/** Normalise a provider plan type label so the UI can group plans by it. */
function normalisePlanType(raw: unknown, name: string): string {
  const value = String(raw ?? '').trim();
  if (!value) return detectPlanType(name);
  const fromLabel = detectPlanType(value);
  if (fromLabel) return fromLabel;
  return value.length <= 4 ? value.toUpperCase() : value;
}

@Injectable()
export class DataService {
  constructor(
    private readonly walletsService: WalletsService,
    private readonly refundsService: RefundsService,
    private readonly transactionsService: TransactionsService,
    private readonly idempotencyService: IdempotencyService,
    private readonly providerRouting: ProviderRoutingService,
    private readonly pinService: PinService,
    private readonly pricing: PricingService,
    private readonly settlementWaiter: SettlementWaiter,
  ) {}

  /**
   * Networks for the data purchase form — taken from the aggregator that will
   * actually fulfil the purchase. No provider serving DATA ⇒ empty list, never
   * a DB fallback, since we buy from the aggregators.
   */
  async getNetworks(): Promise<Array<{ code: string; name: string; isActive: boolean; displayOrder: number }>> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.DATA);
    if (!serving || typeof serving.adapter.getDataNetworks !== 'function') return [];
    const networks = await serving.adapter.getDataNetworks();
    return networks.map((n, index) => ({
      code: n.code,
      name: n.name,
      isActive: true,
      displayOrder: index,
    }));
  }

  /**
   * Plans for a network — the routed aggregator's live catalogue only.
   * The local DB catalogue is intentionally not consulted: what the UI shows is
   * exactly what the selected aggregator prices and fulfils.
   */
  async getDataPlans(networkCode?: string): Promise<Record<string, unknown>[]> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.DATA);
    if (!serving || !networkCode) return [];
    const raw = await serving.adapter.getDataPlans(networkCode);
    if (!Array.isArray(raw)) return [];
    const plans: Record<string, unknown>[] = [];
    for (const item of raw) {
      const p = (item ?? {}) as ProviderCataloguePlan;
      const costPrice = Number(p['price'] ?? p.price ?? p['sellingPrice'] ?? p.sellingPrice ?? 0);
      const id = String(p['providerPlanId'] ?? p.id ?? '');
      if (!id || !Number.isFinite(costPrice) || costPrice <= 0) continue;
      // The aggregator's price is our cost. Users are shown the marked-up
      // selling price, so the price listed here is the price charged at
      // purchase (see PricingService) instead of a sale at cost.
      const sellingPrice = await this.pricing.getSellingPrice(ServiceType.DATA, costPrice);
      plans.push({
        id,
        providerPlanId: id,
        name: String(p['name'] ?? p.name ?? ''),
        price: sellingPrice,
        sellingPrice,
        validity: String(p['validity'] ?? p.validity ?? ''),
        volume: String(p['volume'] ?? ''),
        planType: normalisePlanType(p['planType'] ?? p['plan_type'], String(p['name'] ?? p.name ?? '')),
      });
    }
    return plans;
  }

  async purchase(
    userId: string,
    dto: DataPurchaseDto,
    idempotencyKey: string,
  ): Promise<{ transaction: unknown; status: string }> {
    const existing = await this.idempotencyService.check(userId, idempotencyKey, '/data/purchase', dto);
    if (existing) {
      if (existing.transactionId) {
        const tx = await this.transactionsService.findById(existing.transactionId);
        if (tx) return { transaction: tx, status: 'existing' };
      }
      throw new ConflictException('This request is already being processed. Please wait.');
    }

    let plan: any;
    let quote: any;
    try {
      // Verify transaction PIN before any money movement
      await this.pinService.verifyPin(userId, dto.pin);

      // Validate the network against the aggregator that will actually fulfil the
      // purchase — not the local DB catalogue.
      const serving = await this.providerRouting.getServingProvider(ServiceType.DATA);
      if (serving && typeof serving.adapter.getDataNetworks === 'function') {
        const supported = await serving.adapter.getDataNetworks();
        if (supported.length > 0 && !supported.some((n) => n.code === dto.networkCode)) {
          throw new BadRequestException(
            `The selected network is not supported for data purchase`,
          );
        }
      }

      // Validate the chosen plan against the serving aggregator's live catalogue
      // before any money movement — no DB plan records are consulted.
      plan = await this.resolveDataPlan(dto.networkCode, dto.planId);
      if (!plan) throw new BadRequestException('This data plan is not available from the active provider');

      // The provider's catalogue price is the COST; the customer price comes from
      // the same quote the plan list served, so the price shown is the price
      // charged and the difference is the platform margin.
      const costPriceKobo = Number(
        plan['price'] ?? plan['sellingPrice'] ?? plan.price ?? plan.sellingPrice ?? 0,
      );
      if (!Number.isFinite(costPriceKobo) || costPriceKobo <= 0) {
        throw new BadRequestException('This data plan has no valid price');
      }
      quote = await this.pricing.quote({
        serviceType: ServiceType.DATA,
        unitCostKobo: costPriceKobo,
      });
      this.pricing.assertQuotedPrice(quote, dto.expectedPrice, 'this data plan');

      // Friendly pre-check: fail fast if the wallet can't cover the total charge
      await this.walletsService.ensureSufficientBalance(userId, quote.totalAmount);
    } catch (error) {
      await this.idempotencyService.release(userId, idempotencyKey);
      throw error;
    }

    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    const tx = await this.transactionsService.create({
      userId,
      walletId: wallet.id,
      serviceType: ServiceType.DATA,
      amount: quote.amount,
      fee: quote.fee,
      discount: quote.discount,
      metadata: {
        networkCode: dto.networkCode,
        phoneNumber: dto.phoneNumber,
        planId: String(plan['id'] ?? plan.id ?? dto.planId),
        planName: String(plan['name'] ?? plan.name ?? ''),
        volume: String(plan['volume'] ?? ''),
        pricing: quote.snapshot,
      },
    });

    // Debit wallet — if this fails, no money moved and the provider was never called: fail the transaction directly.
    try {
      await this.walletsService.debit(
        userId,
        quote.totalAmount,
        LedgerEntryType.DATA_PURCHASE,
        tx.internalReference,
        `Data purchase: ${plan.name} for ${dto.phoneNumber}`,
        tx.id,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Wallet error';
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.FAILED, { failureReason: message });
      await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
        status: 'FAILED',
        reference: tx.internalReference,
      } as Record<string, unknown>);
      throw new BadRequestException(message);
    }

    try {
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.PROCESSING);
      const result = await this.providerRouting.executePurchase(ServiceType.DATA, (adapter) =>
        adapter.purchaseData({
          networkCode: dto.networkCode,
          phoneNumber: dto.phoneNumber,
          planId: String(
            plan['providerPlanId'] ?? plan.providerPlanId ?? plan.id ?? dto.planId,
          ),
        }),
      );

      if (result.success) {
        await this.transactionsService.updateStatus(tx.id, TransactionStatus.SUCCESS, {
          providerReference: result.providerReference,
          responsePayload: result as unknown as Record<string, unknown>,
          metadata: {
            ...(tx.metadata ?? {}),
            providerPlanId: String(plan['providerPlanId'] ?? plan.providerPlanId ?? ''),
          },
        });
        await this.idempotencyService.complete(
          userId,
          idempotencyKey,
          tx.id,
          { status: 'SUCCESS', reference: tx.internalReference } as Record<string, unknown>,
        );
        return { transaction: tx, status: 'success' };
      } else if (result.unknown) {
        // Provider accepted the request but has not settled it yet. Never
        // refund here — the bundle may still be delivered; reconciliation
        // requeries this transaction and refunds on a definitive failure.
        await this.transactionsService.updateStatus(tx.id, TransactionStatus.UNKNOWN, {
          providerReference: result.providerReference,
          responsePayload: result as unknown as Record<string, unknown>,
        });

        // The aggregator usually settles within seconds. Wait for the real
        // outcome so the customer is told "successful" (or "failed", with the
        // refund already applied) instead of "we couldn't confirm".
        const settled = await this.settlementWaiter.awaitSettlement(tx.id);
        if (settled?.status === TransactionStatus.SUCCESS) {
          await this.idempotencyService.complete(
            userId,
            idempotencyKey,
            tx.id,
            { status: 'SUCCESS', reference: tx.internalReference } as Record<string, unknown>,
          );
          return { transaction: settled, status: 'success' };
        }
        if (settled?.status === TransactionStatus.FAILED) {
          await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
            status: 'FAILED',
            reference: tx.internalReference,
          } as Record<string, unknown>);
          return { transaction: settled, status: 'failed' };
        }
        const updated = settled ?? (await this.transactionsService.findById(tx.id)) ?? tx;
        await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
          status: 'UNKNOWN',
          reference: tx.internalReference,
        } as Record<string, unknown>);
        return { transaction: updated, status: 'unknown' };
      } else {
        // Claim the terminal transition atomically so a concurrent reconciliation sweep can never double-refund, then refund.
        const claimed =
          await this.transactionsService.failIfUnresolved(tx.id, result.message ?? 'Provider rejected the transaction');
        if (claimed) {
          await this.refundsService.refundPurchase({
            userId,
            amount: quote.totalAmount,
            transactionId: tx.id,
            internalReference: tx.internalReference,
            reason: `Refund for failed data purchase: ${tx.internalReference}`,
          });
        }
        await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
          status: 'FAILED',
          reference: tx.internalReference,
        } as Record<string, unknown>);
        // Refetch so the caller sees the terminal FAILED status and the
        // provider's failureReason — `tx` is the stale pre-purchase snapshot.
        const updated = await this.transactionsService.findById(tx.id);
        return { transaction: updated ?? tx, status: 'failed' };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.UNKNOWN, { failureReason: errorMessage });
      await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
        status: 'UNKNOWN',
        reference: tx.internalReference,
      } as Record<string, unknown>);
      const updated = await this.transactionsService.findById(tx.id);
      return { transaction: updated ?? tx, status: 'unknown' };
    }
  }

  /**
   * Resolve the plan the user selected against the serving aggregator's live
   * catalogue. The local DB is intentionally not consulted — purchases are
   * fulfilled by the aggregator, so only its catalogue is authoritative.
   */
  private async resolveDataPlan(
    networkCode: string,
    planId: string,
  ): Promise<ProviderCataloguePlan | null> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.DATA);
    if (!serving) return null;

    const catalogue = await serving.adapter.getDataPlans(networkCode);
    if (!Array.isArray(catalogue)) return null;
    const matched = catalogue.find((item) => {
      const p = (item ?? {}) as ProviderCataloguePlan;
      const id = String(p['providerPlanId'] ?? p.id ?? p['plan_id'] ?? '');
      return id === planId;
    });
    return (matched ?? null) as unknown as ProviderCataloguePlan;
  }
}
