import { Injectable, Logger } from '@nestjs/common';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { Transaction } from '../../transactions/entities/transaction.entity';
import { TransactionStatus } from '@vtu/types';
import { ReconciliationService } from './reconciliation.service';

/**
 * How long a purchase request may wait for the aggregator to settle before the
 * caller replies "pending". Shared by every purchase service so data, cable,
 * electricity, education, insurance and airtime all behave the same way.
 */
export const SETTLE_WAIT_MS = 20_000;
export const SETTLE_POLL_MS = 2_500;

const SETTLED_STATUSES: TransactionStatus[] = [
  TransactionStatus.SUCCESS,
  TransactionStatus.FAILED,
  TransactionStatus.REFUNDED,
  TransactionStatus.REVERSED,
];

@Injectable()
export class SettlementWaiter {
  private readonly logger = new Logger(SettlementWaiter.name);

  constructor(
    private readonly reconciliation: ReconciliationService,
    private readonly transactionsService: TransactionsService,
  ) {}

  /**
   * Polls the transaction (through the same reconciliation path the background
   * worker uses, so refunds stay atomic and never double-credit) until it is
   * terminal or the wait expires. Null means "still unresolved".
   */
  async awaitSettlement(txId: string): Promise<Transaction | null> {
    const deadline = Date.now() + SETTLE_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      try {
        await this.reconciliation.reconcileOne(txId);
      } catch (error) {
        // Already resolved elsewhere, or the provider query failed — re-read the
        // transaction below and keep waiting for the remaining budget.
        this.logger.debug(`Settlement poll for ${txId} did not settle: ${error}`);
      }
      const current = await this.transactionsService.findById(txId);
      if (current && SETTLED_STATUSES.includes(current.status)) return current;
    }
    return null;
  }
}
