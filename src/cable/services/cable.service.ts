import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { WalletsService } from '../../wallets/services/wallets.service';
import { RefundsService } from '../../wallets/services/refunds.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { IdempotencyService } from '../../idempotency/services/idempotency.service';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { PinService } from '../../users/services/pin.service';
import { UsersService } from '../../users/services/users.service';
import { PricingService } from '../../pricing/services/pricing.service';
import { SettlementWaiter } from '../../reconciliation/services/settlement-waiter.service';
import { ServiceType, TransactionStatus, LedgerEntryType } from '@vtu/types';
import { CableSubscribeDto, CableVerifyDto } from '@vtu/validation';

@Injectable()
export class CableService {
  constructor(
    private readonly walletsService: WalletsService,
    private readonly refundsService: RefundsService,
    private readonly transactionsService: TransactionsService,
    private readonly idempotencyService: IdempotencyService,
    private readonly providerRouting: ProviderRoutingService,
    private readonly pinService: PinService,
    private readonly usersService: UsersService,
    private readonly pricing: PricingService,
    private readonly settlementWaiter: SettlementWaiter,
  ) {}

  /**
   * Cable TV providers (DStv, GOtv, …) as offered by the serving aggregator —
   * its own catalogue, never the local DB. No provider serving CABLE ⇒ empty.
   */
  async getCableProviders(): Promise<Array<{ code: string; name: string; isActive: boolean; displayOrder: number }>> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.CABLE);
    if (!serving) return [];
    const raw = await serving.adapter.getCableProviders();
    if (!Array.isArray(raw)) return [];
    return (raw as Array<Record<string, unknown>>)
      .map((p) => ({
        code: String(p['code'] ?? p.providerCode ?? ''),
        name: String(p['name'] ?? ''),
        isActive: true,
        displayOrder: 0,
      }))
      .map((p, index) => ({ ...p, displayOrder: index }))
      .filter((p) => p.code);
  }

  /**
   * Plans for a cable provider — the routed aggregator's live catalogue only.
   * The local DB plan table is intentionally not consulted.
   */
  async getCablePlans(cableProviderCode?: string): Promise<Record<string, unknown>[]> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.CABLE);
    if (!serving || !cableProviderCode) return [];
    const raw = await serving.adapter.getCablePlans(cableProviderCode);
    if (!Array.isArray(raw)) return [];
    const plans: Record<string, unknown>[] = [];
    for (const item of raw) {
      const p = (item ?? {}) as Record<string, unknown>;
      const costPrice = Number(p['price'] ?? p['sellingPrice'] ?? p.price ?? p.sellingPrice ?? 0);
      const id = String(p['providerPlanId'] ?? p.id ?? p.plan_id ?? '');
      if (!id || !Number.isFinite(costPrice) || costPrice <= 0) continue;
      // Aggregator price is cost: list the marked-up selling price so the
      // subscription costs what the plan list showed.
      const sellingPrice = await this.pricing.getSellingPrice(ServiceType.CABLE, costPrice);
      plans.push({
        id,
        providerPlanId: id,
        name: String(p['name'] ?? ''),
        sellingPrice,
        price: sellingPrice,
        validity: String(p['validity'] ?? ''),
      });
    }
    return plans;
  }

  async verifyCustomer(
    dto: CableVerifyDto,
  ): Promise<unknown> {
    // Validate the provider code against the serving aggregator's catalogue.
    const serving = await this.providerRouting.getServingProvider(ServiceType.CABLE);
    const catalogue = serving ? await serving.adapter.getCableProviders() : [];
    const codeList = Array.isArray(catalogue) ? (catalogue as Array<Record<string, unknown>>) : [];
    if (codeList.length > 0 && !codeList.some((p) => p['code'] === dto.providerCode)) {
      throw new BadRequestException(
        `The selected cable provider is not supported`,
      );
    }
    if (!serving) throw new BadRequestException('No active provider for cable subscriptions');

    try {
      const result = await serving.adapter.verifyCableCustomer({
        identifier: dto.smartcardNumber,
        providerCode: dto.providerCode,
      });
      // Return raw API response directly as requested
      return result;
    } catch (error) {
      // Return network error directly without provider context
      return { 
        success: false, 
        error: error instanceof Error ? error.message : 'Could not verify this cable customer' 
      };
    }
  }

  async subscribe(
    userId: string,
    dto: CableSubscribeDto,
    idempotencyKey: string,
  ): Promise<{ transaction: unknown; status: string }> {
    const existing = await this.idempotencyService.check(userId, idempotencyKey, '/cable/subscribe', dto);
    if (existing) {
      if (existing.transactionId) {
        const tx = await this.transactionsService.findById(existing.transactionId);
        if (tx) return { transaction: tx, status: 'existing' };
      }
      throw new ConflictException('This request is already being processed. Please wait.');
    }

    let plan: any;
    let quote: any;
    let user: any;
    try {
      // Verify transaction PIN before any money movement
      await this.pinService.verifyPin(userId, dto.pin);

      // Validate the provider code against the serving aggregator's catalogue —
      // not the local DB.
      const serving = await this.providerRouting.getServingProvider(ServiceType.CABLE);
      const catalogue = serving ? await serving.adapter.getCableProviders() : [];
      const codeList = Array.isArray(catalogue) ? (catalogue as Array<Record<string, unknown>>) : [];
      if (!serving) throw new BadRequestException('No active provider for cable subscriptions');
      if (codeList.length > 0 && !codeList.some((p) => p['code'] === dto.providerCode)) {
        throw new BadRequestException(
          `The selected cable provider is not supported`,
        );
      }

      // Resolve the plan against the provider's live catalogue — no DB fallback.
      plan = await this.resolveCablePlan(dto.providerCode, dto.planId);
      if (!plan) throw new BadRequestException('This cable plan is not available from the active provider');

      const costPriceKobo = Number(
        plan['sellingPrice'] ?? plan['price'] ?? plan.sellingPrice ?? plan.price ?? 0,
      );
      if (!Number.isFinite(costPriceKobo) || costPriceKobo <= 0) {
        throw new BadRequestException('This cable plan has no valid price');
      }
      // Provider catalogue price is cost; charge the same marked-up quote the
      // plan list served and keep the margin on the transaction.
      quote = await this.pricing.quote({
        serviceType: ServiceType.CABLE,
        unitCostKobo: costPriceKobo,
      });
      this.pricing.assertQuotedPrice(quote, dto.expectedPrice, 'this cable plan');

      // Friendly pre-check: fail fast if the wallet can't cover the total charge
      await this.walletsService.ensureSufficientBalance(userId, quote.totalAmount);

      // Aggregators require a phone on every purchase — use the buyer's
      user = await this.usersService.findById(userId);
    } catch (error) {
      await this.idempotencyService.release(userId, idempotencyKey);
      throw error;
    }

    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    const tx = await this.transactionsService.create({
      userId,
      walletId: wallet.id,
      serviceType: ServiceType.CABLE,
      amount: quote.amount,
      fee: quote.fee,
      discount: quote.discount,
      metadata: {
        cableProviderCode: dto.providerCode,
        smartcardNumber: dto.smartcardNumber,
        planId: String(plan['id'] ?? plan.id ?? dto.planId),
        planName: String(plan['name'] ?? plan.name ?? ''),
        pricing: quote.snapshot,
      },
    });

    // Debit wallet — if this fails, no money moved and the provider was never
    // called: fail the transaction directly (no refund, no UNKNOWN state).
    try {
      await this.walletsService.debit(
        userId,
        quote.totalAmount,
        LedgerEntryType.CABLE_PAYMENT,
        tx.internalReference,
        `Cable subscription: ${plan.name} for ${dto.smartcardNumber}`,
        tx.id,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Wallet error';
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.FAILED, {
        failureReason: message,
      });
      await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
        status: 'FAILED',
        reference: tx.internalReference,
      } as Record<string, unknown>);
      throw new BadRequestException(message);
    }

    try {
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.PROCESSING);

      const result = await this.providerRouting.executePurchase(ServiceType.CABLE, (adapter) =>
        adapter.purchaseCable({
          providerCode: dto.providerCode,
          smartcardNumber: dto.smartcardNumber,
          planId: String(
            plan['providerPlanId'] ?? plan.providerPlanId ?? plan.id ?? dto.planId,
          ),
          customerPhone: user?.phone,
        }),
      );

      if (result.success) {
        await this.transactionsService.updateStatus(tx.id, TransactionStatus.SUCCESS, {
          providerReference: result.providerReference,
          responsePayload: result as unknown as Record<string, unknown>,
        });
        await this.idempotencyService.complete(
          userId,
          idempotencyKey,
          tx.id,
          { status: 'SUCCESS', reference: tx.internalReference } as Record<string, unknown>,
        );
        const updated = await this.transactionsService.findById(tx.id);
        return { transaction: updated ?? tx, status: 'success' };
      } else if (result.unknown) {
        // Provider accepted the request but has not settled it yet. Never
        // refund here — the subscription may still go through; reconciliation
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
        // Claim the terminal transition atomically so a concurrent
        // reconciliation sweep can never double-refund, then refund.
        const claimed = await this.transactionsService.failIfUnresolved(
          tx.id,
          result.message ?? 'Provider rejected the transaction',
        );
        if (claimed) {
          await this.refundsService.refundPurchase({
            userId,
            amount: quote.totalAmount,
            transactionId: tx.id,
            internalReference: tx.internalReference,
            reason: `Refund for failed cable subscription: ${tx.internalReference}`,
          });
        }
        await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
          status: 'FAILED',
          reference: tx.internalReference,
        } as Record<string, unknown>);
        const updated = await this.transactionsService.findById(tx.id);
        return { transaction: updated ?? tx, status: 'failed' };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.UNKNOWN, {
        failureReason: errorMessage,
      });
      await this.idempotencyService.complete(userId, idempotencyKey, tx.id, {
        status: 'UNKNOWN',
        reference: tx.internalReference,
      } as Record<string, unknown>);
      const updated = await this.transactionsService.findById(tx.id);
      return { transaction: updated ?? tx, status: 'unknown' };
    }
  }

  /**
   * Resolve the cable plan the user selected against the serving aggregator's
   * live catalogue. The local DB is intentionally not consulted.
   */
  private async resolveCablePlan(
    providerCode: string,
    planId: string,
  ): Promise<Record<string, unknown> | null> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.CABLE);
    if (!serving) return null;

    const catalogue = await serving.adapter.getCablePlans(providerCode);
    if (!Array.isArray(catalogue)) return null;
    const matched = catalogue.find((item) => {
      const p = (item ?? {}) as Record<string, unknown>;
      const id = String(p['providerPlanId'] ?? p.id ?? p.plan_id ?? '');
      return id === planId;
    });
    return (matched ?? null) as Record<string, unknown> | null;
  }
}