import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { WalletsService } from '../../wallets/services/wallets.service';
import { RefundsService } from '../../wallets/services/refunds.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { IdempotencyService } from '../../idempotency/services/idempotency.service';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { PinService } from '../../users/services/pin.service';
import { ServiceType, TransactionStatus, LedgerEntryType } from '@vtu/types';
import { EducationPurchaseDto } from '@vtu/validation';
import { PricingService } from '../../pricing/services/pricing.service';
import { SettlementWaiter } from '../../reconciliation/services/settlement-waiter.service';

@Injectable()
export class EducationService {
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

  /** VTPass-style education serviceID (the aggregator biller this service buys). */
  private static readonly EDUCATION_SERVICE_CODE = 'waec';

  /**
   * Education products (e.g. WAEC result checker PINs) — the serving
   * aggregator's live catalogue only. The local DB product table is
   * intentionally not consulted since purchases are fulfilled by the aggregator.
   */
  /**
   * Products with the aggregator's cost, used for pricing. The cost is never
   * returned to a customer — the controller only receives getProducts().
   */
  private async resolveProducts(): Promise<Array<{
    id: string; productCode: string; variationCode: string; name: string; sellingPrice: number; costPrice: number; isActive: boolean;
  }>> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.EDUCATION);
    if (!serving || typeof serving.adapter.getEducationProducts !== 'function') return [];
    const raw = await serving.adapter.getEducationProducts();
    if (!Array.isArray(raw)) return [];
    const products: Array<{
      id: string; productCode: string; variationCode: string; name: string; sellingPrice: number; costPrice: number; isActive: boolean;
    }> = [];
    for (const p of raw as Array<Record<string, unknown>>) {
      const variationCode = String(
        p['providerPlanId'] ?? p['variation_code'] ?? p.id ?? '',
      );
      // Adapters emit the catalogue DTO with price already in KOBO.
      const costPrice = Number(p['price'] ?? p.sellingPrice ?? 0);
      if (!variationCode || !Number.isFinite(costPrice) || costPrice <= 0) continue;
      products.push({
        id: variationCode,
        productCode: EducationService.EDUCATION_SERVICE_CODE,
        variationCode,
        name: String(p['name'] ?? ''),
        // List the selling price, so the price shown equals the price charged.
        sellingPrice: await this.pricing.getSellingPrice(ServiceType.EDUCATION, costPrice),
        costPrice,
        isActive: true,
      });
    }
    return products;
  }

  async getProducts(): Promise<Array<{
    id: string; productCode: string; variationCode: string; name: string; sellingPrice: number; isActive: boolean;
  }>> {
    const products = await this.resolveProducts();
    return products.map((p) => ({
      id: p.id,
      productCode: p.productCode,
      variationCode: p.variationCode,
      name: p.name,
      sellingPrice: p.sellingPrice,
      isActive: p.isActive,
    }));
  }

  async purchase(
    userId: string,
    dto: EducationPurchaseDto,
    idempotencyKey: string,
  ): Promise<{ transaction: unknown; status: string }> {
    const existing = await this.idempotencyService.check(
      userId,
      idempotencyKey,
      '/education/purchase',
      dto,
    );
    if (existing) {
      if (existing.transactionId) {
        const tx = await this.transactionsService.findById(existing.transactionId);
        if (tx) return { transaction: tx, status: 'existing' };
      }
      throw new ConflictException('This request is already being processed. Please wait.');
    }

    let product: any;
    let quote: any;
    let quantity: number;
    try {
      // Verify transaction PIN before any money movement
      await this.pinService.verifyPin(userId, dto.pin);

      // Resolve the product against the serving aggregator's live catalogue —
      // no DB product records are consulted.
      const products = await this.resolveProducts();
      product = products.find(
        (p) =>
          p.productCode === dto.productCode &&
          p.variationCode === dto.variationCode,
      );
      if (!product) throw new BadRequestException('This education product is not available from the active provider');

      quantity = dto.quantity ?? 1;
      // Price from the aggregator's cost, with the platform margin applied by the
      // shared pricing policy; `totalAmount` is what is debited and refunded.
      quote = await this.pricing.quote({
        serviceType: ServiceType.EDUCATION,
        unitCostKobo: product.costPrice,
        quantity,
      });
      this.pricing.assertQuotedPrice(
        quote,
        dto.expectedPrice,
        `this education product (${quantity} × ${product.name})`,
      );

      await this.walletsService.ensureSufficientBalance(userId, quote.totalAmount);
    } catch (error) {
      await this.idempotencyService.release(userId, idempotencyKey);
      throw error;
    }

    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    const tx = await this.transactionsService.create({
      userId,
      walletId: wallet.id,
      serviceType: ServiceType.EDUCATION,
      amount: quote.amount,
      fee: quote.fee,
      discount: quote.discount,
      metadata: {
        productCode: dto.productCode,
        variationCode: dto.variationCode,
        productName: product.name,
        quantity,
        phoneNumber: dto.phoneNumber,
        pricing: quote.snapshot,
      },
    });

    try {
      await this.walletsService.debit(
        userId,
        quote.totalAmount,
        LedgerEntryType.EDUCATION_PURCHASE,
        tx.internalReference,
        `Education purchase: ${quantity} × ${product.name} for ${dto.phoneNumber}`,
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
      const result = await this.providerRouting.executePurchase(
        ServiceType.EDUCATION,
        (adapter) =>
          adapter.purchaseEducation?.({
            productCode: dto.productCode,
            variationCode: dto.variationCode,
            phoneNumber: dto.phoneNumber,
            quantity,
          }) ?? Promise.resolve({ success: false, message: 'Active provider does not support education purchases' }),
      );

      if (result.success) {
        // Carry the provider's PIN/serial cards into the transaction metadata
        // so the receipt and history screens can show them.
        const txMeta = { ...(tx.metadata ?? {}) };
        if (result.metadata) Object.assign(txMeta, result.metadata);
        await this.transactionsService.updateStatus(tx.id, TransactionStatus.SUCCESS, {
          providerReference: result.providerReference,
          responsePayload: result as unknown as Record<string, unknown>,
          metadata: txMeta,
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
        // refund here — the PIN may still be issued; reconciliation requeries
        // this transaction and refunds on a definitive failure.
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
            reason: `Refund for failed education purchase: ${tx.internalReference}`,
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
}
