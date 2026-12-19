import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { WalletsService } from '../../wallets/services/wallets.service';
import { RefundsService } from '../../wallets/services/refunds.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { IdempotencyService } from '../../idempotency/services/idempotency.service';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { PinService } from '../../users/services/pin.service';
import { UsersService } from '../../users/services/users.service';
import { ServiceType, TransactionStatus, LedgerEntryType, MeterType } from '@vtu/types';
import { ElectricityPayDto, ElectricityVerifyDto } from '@vtu/validation';
import { PricingService } from '../../pricing/services/pricing.service';
import { SettlementWaiter } from '../../reconciliation/services/settlement-waiter.service';

@Injectable()
export class ElectricityService {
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

  private async getValidatedDisco(providerCode: string) {
    const serving = await this.providerRouting.getServingProvider(ServiceType.ELECTRICITY);
    if (!serving) throw new BadRequestException('No active provider for electricity payments');
    const raw = await serving.adapter.getElectricityProviders();
    const discos = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    if (discos.length > 0 && !discos.some((d) => d['code'] === providerCode)) {
      throw new BadRequestException(
        `The selected disco is not supported for electricity payments`,
      );
    }
    const name = discos.find((d) => d['code'] === providerCode)?.['name'];
    return { adapter: serving.adapter, providerName: name ? String(name) : providerCode };
  }

  /** Discos (Ikeja Electric, Eko, ...) as offered by the serving aggregator — its own catalogue, never the local DB. No provider serving ELECTRICITY => empty. */
  async getDiscos(): Promise<Array<{ code: string; name: string; isActive: boolean; displayOrder: number }>> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.ELECTRICITY);
    if (!serving) return [];
    const raw = await serving.adapter.getElectricityProviders();
    if (!Array.isArray(raw)) return [];
    return (raw as Array<Record<string, unknown>>)
      .map((d) => ({
        code: String(d['code'] ?? ''),
        name: String(d['name'] ?? ''),
        isActive: true,
        displayOrder: 0,
      }))
      .map((d, index) => ({ ...d, displayOrder: index }))
      .filter((d) => d.code);
  }

  /** Tariff/meter-type options for a disco — the routed aggregator's live catalogue only. Electricity purchases are amount-driven and validated by the adapter, so aggregators without a variation catalogue yield [] here. */
  async getTariffs(discoCode?: string, meterType?: MeterType): Promise<Record<string, unknown>[]> {
    const serving = await this.providerRouting.getServingProvider(ServiceType.ELECTRICITY);
    if (!serving || !discoCode) return [];
    if (typeof serving.adapter.getElectricityTariffs !== 'function') return [];
    const raw = await serving.adapter.getElectricityTariffs(discoCode);
    if (!Array.isArray(raw)) return [];
    const rows: Record<string, unknown>[] = [];
    (raw as Array<Record<string, unknown>>).forEach((t, index) => {
      const rowMeterType = String(t['meterType'] ?? '');
      if (meterType && rowMeterType && rowMeterType !== meterType) return;
      rows.push({
        id: String(t['providerPlanId'] ?? t['id'] ?? index),
        tariffId: String(t['providerPlanId'] ?? t['id'] ?? index),
        name: String(t['name'] || rowMeterType || ''),
        meterType: rowMeterType || String(meterType ?? ''),
        sellingPrice: Number(t['price'] ?? t['sellingPrice'] ?? 0),
      });
    });
    return rows;
  }

  async verifyMeter(
    dto: ElectricityVerifyDto,
  ): Promise<{ valid: boolean; code?: number; customerName?: string; error?: string }> {
    // Validate the disco against the serving aggregator's catalogue — not the DB.
    const { adapter } = await this.getValidatedDisco(dto.providerCode);

    try {
      const result = await adapter.verifyElectricityMeter({
        identifier: dto.meterNumber,
        providerCode: dto.providerCode,
        meterType: dto.meterType as MeterType,
      });
      // Return the raw Pairgate API response transformed for UI compatibility
      // Pairgate returns: { code: 200, status: 'success'|'failed', data: { status: true|false, customer_name: '...' } }
      if (result && typeof result === 'object') {
        const rawData = result as {
          data?: { status: boolean; customer_name?: string };
          code?: number;
          status?: string;
          error?: string;
        };
        // Transform Pairgate response for UI: check data.status for validity
        if (rawData?.data?.status === true) {
          return { valid: true, code: rawData.code, customerName: rawData.data.customer_name };
        }
        // If status is not true, mark as invalid with error message
        return {
          valid: false,
          code: rawData.code,
          error: rawData.data?.customer_name
            ? 'Meter verification failed'
            : 'Could not verify this meter. Check the number and try again.',
        };
      }
      // If result is not an object, return invalid
      return { valid: false, error: 'Could not verify this meter. Check the number and try again.' };
    } catch (error) {
      // Return in the exact VerificationResult format the UI expects
      return {
        valid: false,
        error: error instanceof Error ? error.message : 'Could not verify this meter. Check the number and try again.',
      };
    }
  }

  async pay(
    userId: string,
    dto: ElectricityPayDto,
    idempotencyKey: string,
  ): Promise<{ transaction: unknown; status: string }> {
    const existing = await this.idempotencyService.check(userId, idempotencyKey, '/electricity/pay', dto);
    if (existing) {
      if (existing.transactionId) {
        const tx = await this.transactionsService.findById(existing.transactionId);
        if (tx) return { transaction: tx, status: 'existing' };
      }
      throw new ConflictException('This request is already being processed. Please wait.');
    }

    let quote: any;
    let user: any;
    let discoName: string;
    try {
      // Verify transaction PIN before any money movement
      await this.pinService.verifyPin(userId, dto.pin);

      // Validate the disco against the serving aggregator's catalogue — not the DB.
      const validated = await this.getValidatedDisco(dto.providerCode);
      discoName = validated.providerName;

      // Electricity purchases are amount-driven: the amount the user entered is the
      // authoritative amount, validated against provider minimums by the adapter.
      const purchaseAmountKobo = dto.amount;

      if (!Number.isFinite(purchaseAmountKobo) || purchaseAmountKobo <= 0) {
        throw new BadRequestException('Invalid purchase amount');
      }

      // The amount entered is the face value loaded on the meter; any platform
      // fee is added on top and recorded on the transaction, never taken out of
      // the customer's units.
      quote = await this.pricing.quote({
        serviceType: ServiceType.ELECTRICITY,
        unitCostKobo: purchaseAmountKobo,
      });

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
      serviceType: ServiceType.ELECTRICITY,
      amount: quote.amount,
      fee: quote.fee,
      discount: quote.discount,
      metadata: {
        discoCode: dto.providerCode,
        meterNumber: dto.meterNumber,
        meterType: dto.meterType,
        validity: dto.validity,
        pricing: quote.snapshot,
      },
    });

    // Debit wallet — if this fails, no money moved and the provider was never
    // called: fail the transaction directly (no refund, no UNKNOWN state).
    try {
      await this.walletsService.debit(
        userId,
        quote.totalAmount,
        LedgerEntryType.ELECTRICITY_PAYMENT,
        tx.internalReference,
        `Electricity payment: ${discoName} meter ${dto.meterNumber}`,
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

      const result = await this.providerRouting.executePurchase(ServiceType.ELECTRICITY, (adapter) =>
        adapter.purchaseElectricity({
          providerCode: dto.providerCode,
          meterNumber: dto.meterNumber,
          meterType: dto.meterType as MeterType,
          amount: dto.amount,
          customerPhone: user?.phone,
        }),
      );

      if (result.success) {
        // Capture prepaid token and units from provider metadata into tx metadata
        const resultMetadata: Record<string, unknown> = {};
        if (typeof result.metadata?.['token'] === 'string')
          resultMetadata['token'] = result.metadata['token'];
        if (typeof result.metadata?.['units'] === 'string')
          resultMetadata['units'] = result.metadata['units'];
        await this.transactionsService.updateStatus(tx.id, TransactionStatus.SUCCESS, {
          providerReference: result.providerReference,
          responsePayload: result as unknown as Record<string, unknown>,
          metadata: resultMetadata,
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
        // refund here — the meter may still be credited; reconciliation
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
            reason: `Refund for failed electricity payment: ${tx.internalReference}`,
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