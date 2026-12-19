import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InsuranceOption } from '../entities/insurance-option.entity';
import { WalletsService } from '../../wallets/services/wallets.service';
import { RefundsService } from '../../wallets/services/refunds.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { IdempotencyService } from '../../idempotency/services/idempotency.service';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { PinService } from '../../users/services/pin.service';
import { UsersService } from '../../users/services/users.service';
import { ServiceType, TransactionStatus, LedgerEntryType } from '@vtu/types';
import { InsurancePurchaseDto } from '@vtu/validation';
import { SettlementWaiter } from '../../reconciliation/services/settlement-waiter.service';
import { PricingService } from '../../pricing/services/pricing.service';

@Injectable()
export class InsuranceService {
  constructor(
    @InjectRepository(InsuranceOption)
    private readonly optionRepo: Repository<InsuranceOption>,
    private readonly walletsService: WalletsService,
    private readonly refundsService: RefundsService,
    private readonly transactionsService: TransactionsService,
    private readonly idempotencyService: IdempotencyService,
    private readonly providerRouting: ProviderRoutingService,
    private readonly pinService: PinService,
    private readonly usersService: UsersService,
    private readonly settlementWaiter: SettlementWaiter,
    private readonly pricing: PricingService,
  ) {}

  async getOptions(): Promise<InsuranceOption[]> {
    return this.optionRepo.find({
      where: { isActive: true },
      order: { displayOrder: 'ASC' },
    });
  }

  async purchase(
    userId: string,
    dto: InsurancePurchaseDto,
    idempotencyKey: string,
  ): Promise<{ transaction: unknown; status: string }> {
    await this.pricing.assertServiceVisible(ServiceType.INSURANCE);

    const existing = await this.idempotencyService.check(
      userId,
      idempotencyKey,
      '/insurance/purchase',
      dto,
    );
    if (existing) {
      if (existing.transactionId) {
        const tx = await this.transactionsService.findById(existing.transactionId);
        if (tx) return { transaction: tx, status: 'existing' };
      }
      throw new ConflictException('This request is already being processed. Please wait.');
    }

    let option: any;
    let user: any;
    try {
      // Verify transaction PIN before any money movement
      await this.pinService.verifyPin(userId, dto.pin);

      option = await this.optionRepo.findOne({
        where: { productCode: dto.productCode, variationCode: dto.variationCode, isActive: true },
      });
      if (!option) throw new BadRequestException('Invalid or inactive insurance option');

      await this.walletsService.ensureSufficientBalance(userId, option.sellingPrice);

      user = await this.usersService.findById(userId);
    } catch (error) {
      await this.idempotencyService.release(userId, idempotencyKey);
      throw error;
    }

    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    const tx = await this.transactionsService.create({
      userId,
      walletId: wallet.id,
      serviceType: ServiceType.INSURANCE,
      amount: option.sellingPrice,
      metadata: {
        productCode: dto.productCode,
        variationCode: dto.variationCode,
        productName: option.name,
        plateNumber: dto.plateNumber,
        insuredName: dto.insuredName,
        // Insurance is priced from its own DB option, so record a snapshot here
        // too. Reports and referral commission read margin from this block.
        pricing: {
          version: 1,
          serviceType: ServiceType.INSURANCE,
          quantity: 1,
          costPrice: option.costPrice,
          amount: option.sellingPrice,
          fee: 0,
          discount: 0,
          totalAmount: option.sellingPrice,
          margin: option.sellingPrice - option.costPrice,
          markupPercent:
            option.costPrice > 0
              ? Math.round(
                  ((option.sellingPrice - option.costPrice) / option.costPrice) * 10000,
                ) / 100
              : 0,
          roundUpKobo: 1,
          quotedAt: new Date().toISOString(),
        },
      },
    });

    try {
      await this.walletsService.debit(
        userId,
        option.sellingPrice,
        LedgerEntryType.INSURANCE_PURCHASE,
        tx.internalReference,
        `Insurance purchase: ${option.name} for ${dto.plateNumber}`,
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
        ServiceType.INSURANCE,
        (adapter) =>
          adapter.purchaseInsurance?.({
            productCode: dto.productCode,
            variationCode: dto.variationCode,
            plateNumber: dto.plateNumber,
            insuredName: dto.insuredName,
            chassisNumber: dto.chassisNumber,
            engineCapacity: dto.engineCapacity,
            vehicleMake: dto.vehicleMake,
            vehicleModel: dto.vehicleModel,
            vehicleColor: dto.vehicleColor,
            yearOfMake: dto.yearOfMake,
            stateCode: dto.stateCode,
            lgaCode: dto.lgaCode,
            customerPhone: dto.phoneNumber,
            customerEmail: user?.email ?? undefined,
          }) ?? Promise.resolve({ success: false, message: 'Active provider does not support insurance purchases' }),
      );

      if (result.success) {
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
        // refund here — the policy may still be issued; reconciliation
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
        const claimed = await this.transactionsService.failIfUnresolved(
          tx.id,
          result.message ?? 'Provider rejected the transaction',
        );
        if (claimed) {
          await this.refundsService.refundPurchase({
            userId,
            amount: option.sellingPrice,
            transactionId: tx.id,
            internalReference: tx.internalReference,
            reason: `Refund for failed insurance purchase: ${tx.internalReference}`,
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
