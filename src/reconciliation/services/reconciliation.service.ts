import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ReconciliationRecord } from '../entities/reconciliation-record.entity';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { RefundsService, RefundOutcome } from '../../wallets/services/refunds.service';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { AdminAlertsService } from '../../notifications/services/admin-alerts.service';
import { ServiceType, TransactionStatus } from '@vtu/types';

const MAX_UNRESOLVED_AGE_HOURS = 24;

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    @InjectRepository(ReconciliationRecord)
    private readonly recordRepo: Repository<ReconciliationRecord>,
    private readonly transactionsService: TransactionsService,
    private readonly refundsService: RefundsService,
    private readonly providerRouting: ProviderRoutingService,
    private readonly adminAlerts: AdminAlertsService,
  ) {}

  /**
   * Sweeps all unresolved (UNKNOWN / stuck PENDING+PROCESSING) transactions,
   * queries the provider for truth, and resolves each one.
   */
  async reconcilePendingTransactions(): Promise<{
    checked: number;
    resolved: number;
    refunded: number;
    confirmed: number;
  }> {
    const unresolved = await this.transactionsService.findUnresolved();
    this.logger.log(`Reconciliation sweep starting: ${unresolved.length} unresolved transaction(s)`);

    let resolved = 0;
    let refunded = 0;
    let confirmed = 0;

    for (const tx of unresolved) {
      try {
        const outcome = await this.reconcileOne(tx.id);
        if (outcome === 'confirmed') confirmed++;
        else if (outcome === 'refunded') refunded++;
        if (outcome !== 'still-unresolved') resolved++;
      } catch (error) {
        this.logger.error(`Reconciliation failed for ${tx.internalReference}`, error);
      }
    }

    return { checked: unresolved.length, resolved, refunded, confirmed };
  }

  /**
   * Unresolved transactions awaiting reconciliation — powers the admin view.
   */
  async listUnresolved() {
    const txs = await this.transactionsService.findUnresolved();
    return txs.map((tx) => ({
      id: tx.id,
      internalReference: tx.internalReference,
      serviceType: tx.serviceType,
      status: tx.status,
      amount: Number(tx.amount),
      providerReference: tx.providerReference,
      createdAt: tx.createdAt,
    }));
  }

  /** Past reconcile attempts for one transaction, newest first. */
  async listRecordsForTransaction(transactionId: string) {
    return this.recordRepo.find({
      where: { transactionId },
      order: { createdAt: 'DESC' },
      take: 10,
    });
  }

  /**
   * Reconciles a single transaction against the provider.
   * Returns the action taken.
   */
  async reconcileOne(txId: string): Promise<string> {
    const tx = await this.transactionsService.findByIdOrFail(txId);

    // Only unresolved states may be reconciled
    const reconcilable = [
      TransactionStatus.UNKNOWN,
      TransactionStatus.PENDING,
      TransactionStatus.PROCESSING,
    ];
    if (!reconcilable.includes(tx.status)) {
      throw new Error(`Transaction ${tx.internalReference} is not in a reconcilable state (${tx.status})`);
    }

    // STALE pending transactions (created > 24h ago, never reached the provider)
    // are almost certainly dead — confirm nothing happened, then refund.
    const ageHours = (Date.now() - tx.createdAt.getTime()) / (1000 * 60 * 60);
    if (
      (tx.status === TransactionStatus.PENDING || tx.status === TransactionStatus.PROCESSING) &&
      ageHours > MAX_UNRESOLVED_AGE_HOURS
    ) {
      return this.finalizeAsFailed(tx, 'Auto-refund: transaction unresolved for over 24 hours');
    }

    const provider = await this.providerRouting.getProviderForService(tx.serviceType);
    const providerRef = tx.providerReference;

    if (!providerRef) {
      // No provider reference — the request likely never reached the provider.
      // If it is old enough, treat as failed; otherwise leave for a later sweep.
      if (ageHours > 1) {
        return this.finalizeAsFailed(tx, 'No provider reference after 1 hour — treating as failed');
      }
      await this.record(tx, null, 'DEFERRED', { reason: 'No provider reference yet' });
      return 'still-unresolved';
    }

    // Query the provider for the real status
    let providerResult;
    try {
      providerResult = await provider.queryTransaction(providerRef);
    } catch (error) {
      this.logger.warn(`Provider query failed for ${tx.internalReference}, deferring`, error);
      await this.record(tx, null, 'DEFERRED', { reason: 'Provider query failed' });
      return 'still-unresolved';
    }

    if (providerResult.success && !providerResult.unknown) {
      await this.transactionsService.updateStatus(tx.id, TransactionStatus.SUCCESS, {
        providerReference: providerResult.providerReference,
        responsePayload: providerResult as unknown as Record<string, unknown>,
      });
      await this.record(tx, 'SUCCESS', 'CONFIRMED_SUCCESS', { providerResult });
      return 'confirmed';
    }

    if (!providerResult.success && !providerResult.unknown) {
      return this.finalizeAsFailed(tx, 'Provider confirmed transaction failed');
    }

    // Provider still ambiguous — defer to the next sweep
    await this.record(tx, 'UNKNOWN', 'DEFERRED', { providerResult });
    return 'still-unresolved';
  }

  private async finalizeAsFailed(tx: { id: string; userId: string; internalReference: string; amount: number; totalAmount: number; serviceType: ServiceType; status: TransactionStatus; providerReference: string | null }, reason: string): Promise<string> {
    // Atomic claim: only the worker that flips the status to FAILED may refund,
    // so concurrent sweeps can never double-refund.
    const claimed = await this.transactionsService.failIfUnresolved(tx.id, reason);
    if (!claimed) return 'already-resolved';

    let outcome: RefundOutcome;
    try {
      // RefundsService verifies the funds were actually debited and is
      // idempotent (unique ledger reference) — no refund without a debit,
      // no double credit even if a previous attempt partially completed.
      outcome = await this.refundsService.refundPurchase({
        userId: tx.userId,
        // Refund what was actually debited (amount + fee), not just the face
        // value — the customer must not lose a fee for a failed purchase.
        amount: Number(tx.totalAmount || tx.amount),
        transactionId: tx.id,
        internalReference: tx.internalReference,
        reason: `Refund (reconciled): ${reason}`,
      });
    } catch (error) {
      // The claim succeeded but the credit failed — record loudly so admins
      // can intervene; do not silently strand the user's money.
      this.logger.error(`Refund credit failed for ${tx.internalReference}`, error);
      await this.record(tx, 'FAILED', 'REFUND_FAILED', {
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      void this.adminAlerts.alert({
        title: 'Refund failed during reconciliation',
        message: `Transaction ${tx.internalReference} failed and the refund credit did not go through. Error: ${error instanceof Error ? error.message : String(error)}`,
        metadata: { transactionId: tx.id, internalReference: tx.internalReference },
      });
      return 'refund-failed';
    }

    if (outcome === 'no-debit') {
      // Funds were never debited (e.g. wallet check failed after creation) —
      // fail the transaction WITHOUT crediting anything (spec invariant).
      await this.record(tx, 'FAILED', 'FAILED_NO_REFUND', { reason });
      return 'failed-no-refund';
    }
    if (outcome === 'already-refunded') {
      await this.record(tx, 'FAILED', 'ALREADY_REFUNDED', { reason });
      return 'already-refunded';
    }

    await this.record(tx, 'FAILED', 'REFUNDED', { reason });
    return 'refunded';
  }

  private async record(
    tx: { id: string; internalReference: string; serviceType: ServiceType; status: TransactionStatus; providerReference: string | null },
    providerStatus: string | null,
    actionTaken: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.recordRepo.save(
      this.recordRepo.create({
        transactionId: tx.id,
        providerId: null,
        previousStatus: tx.status,
        providerStatus,
        actionTaken,
        metadata: { internalReference: tx.internalReference, ...metadata },
      }),
    );
  }
}
