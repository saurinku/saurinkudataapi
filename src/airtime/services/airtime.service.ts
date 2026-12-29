import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { WalletsService } from '../../wallets/services/wallets.service';
import { RefundsService } from '../../wallets/services/refunds.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { IdempotencyService } from '../../idempotency/services/idempotency.service';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { PinService } from '../../users/services/pin.service';
import { ServiceType, TransactionStatus, LedgerEntryType } from '@vtu/types';
import { AirtimePurchaseDto } from '@vtu/validation';
import { PricingService } from '../../pricing/services/pricing.service';
import { SettlementWaiter } from '../../reconciliation/services/settlement-waiter.service';

@Injectable()
export class AirtimeService {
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
   * Networks for the airtime purchase form.
   *
   * Purchases always go through the routed aggregator, so the network list shown
   * to users is that provider's own supported networks — never the local DB
   * catalogue. When no aggregator can serve AIRTIME there is no provider data to
   * display, so the list is empty rather than showing DB rows users can't buy.
   */
  async getNetworks(): Promise<Array<{ code: string; name: string; isActive: boolean; displayOrder: number }>> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.AIRTIME);
    if (!serving || typeof serving.adapter.getAirtimeNetworks !== 'function') return [];
    const networks = await serving.adapter.getAirtimeNetworks();
    return networks.map((n, index) => ({
      code: n.code,
      name: n.name,
      isActive: true,
      displayOrder: index,
    }));
  }

  async purchase(
    userId: string,
    dto: AirtimePurchaseDto,
    idempotencyKey: string,
  ): Promise<{ transaction: unknown; status: string }> {
    const pin = dto.pin;
    // Check idempotency
    const existing = await this.idempotencyService.check(
      userId,
      idempotencyKey,
      '/airtime/purchase',
      dto,
    );

    if (existing) {
      if (existing.transactionId) {
        const tx = await this.transactionsService.findById(existing.transactionId);
        if (tx) return { transaction: tx, status: 'existing' };
      }
      throw new ConflictException('This request is already being processed. Please wait.');
    }

    let quote: any;
    try {
      // Verify transaction PIN before any money movement
      await this.pinService.verifyPin(userId, pin);

      // The amount the user typed is the face value the provider is asked to
      // deliver; any platform markup or service fee sits on top of it and is
      // recorded on the transaction rather than silently shrinking the top-up.
      // The typed amount is the face value delivered to the user. The provider
      // discount for that network gives the platform cost, and the markup rule
      // is applied on that cost to get what the user pays.
      quote = await this.pricing.quote({
        serviceType: ServiceType.AIRTIME,
        unitCostKobo: dto.amount,
        networkCode: dto.networkCode,
      });

      // Friendly pre-check: fail fast if the wallet can't cover the total charge
      await this.walletsService.ensureSufficientBalance(userId, quote.totalAmount);

      // Validate the network against the aggregator that will actually fulfil the
      // purchase — not the local DB catalogue.
      const serving = await this.providerRouting.getServingProvider(ServiceType.AIRTIME);
      if (serving && typeof serving.adapter.getAirtimeNetworks === 'function') {
        const supported = await serving.adapter.getAirtimeNetworks();
        if (
          supported.length > 0 &&
          !supported.some((n) => n.code === dto.networkCode)
        ) {
          throw new BadRequestException(
            `The selected network is not supported for airtime purchase`,
          );
        }
      }
    } catch (error) {
      await this.idempotencyService.release(userId, idempotencyKey);
      throw error;
    }

    // Provider is resolved inside executePurchase (routing + stats tracking)

    // Create transaction
    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    const tx = await this.transactionsService.create({
      userId,
      walletId: wallet.id,
      serviceType: ServiceType.AIRTIME,
      amount: quote.amount,
      fee: quote.fee,
      discount: quote.discount,
      metadata: {
        networkCode: dto.networkCode,
        phoneNumber: dto.phoneNumber,
        pricing: quote.snapshot,
      },
    });

    // Debit wallet — if this fails, no money moved and the provider was never
    // called: fail the transaction directly (no refund, no UNKNOWN state).
    try {
      await this.walletsService.debit(
        userId,
        quote.totalAmount,
        LedgerEntryType.AIRTIME_PURCHASE,
        tx.internalReference,
        `Airtime purchase: ${dto.networkCode} ${dto.phoneNumber}`,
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
      // Update status to PROCESSING
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.PROCESSING);

      // Send to the routed aggregator and record the outcome for the dashboard
      const result = await this.providerRouting.executePurchase(ServiceType.AIRTIME, (adapter) =>
        adapter.purchaseAirtime({
          networkCode: dto.networkCode,
          phoneNumber: dto.phoneNumber,
          amount: dto.amount,
        }),
      );

      if (result.success) {
        await this.transactionsService.updateStatus(tx.id, TransactionStatus.SUCCESS, {
          providerReference: result.providerReference,
          responsePayload: result as unknown as Record<string, unknown>,
        });

        // Mark idempotency as complete
        await this.idempotencyService.complete(
          userId,
          idempotencyKey,
          tx.id,
          { status: 'SUCCESS', reference: tx.internalReference } as Record<string, unknown>,
        );

        return { transaction: tx, status: 'success' };
      } else if (result.unknown) {
        // Provider accepted the request but has not settled it yet. Never
        // refund here — the top-up may still be delivered; reconciliation
        // requeries this transaction and refunds on a definitive failure.
        await this.transactionsService.updateStatus(tx.id, TransactionStatus.UNKNOWN, {
          providerReference: result.providerReference,
          responsePayload: result as unknown as Record<string, unknown>,
        });

        // The aggregator usually settles a top-up within seconds. Wait for the
        // real outcome so the customer is told "successful" (or "failed", with
        // the refund already applied) instead of "we couldn't confirm".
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
        // Provider explicitly failed — claim the terminal transition atomically
        // so a concurrent reconciliation sweep can never double-refund.
        const claimed = await this.transactionsService.failIfUnresolved(tx.id, result.message ?? 'Provider rejected the transaction');
        if (claimed) {
          await this.refundsService.refundPurchase({
            userId,
            amount: quote.totalAmount,
            transactionId: tx.id,
            internalReference: tx.internalReference,
            reason: `Refund for failed airtime purchase: ${tx.internalReference}`,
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
      // Provider error — mark unknown and let reconciliation handle it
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
