import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LedgerEntry } from '../../ledger/entities/ledger-entry.entity';
import { LedgerDirection, LedgerEntryType } from '@vtu/types';
import { WalletsService } from './wallets.service';

export type RefundOutcome = 'refunded' | 'already-refunded' | 'no-debit';

/**
 * Credits a purchase refund exactly once.
 *
 * Guards enforced here (spec §21, §64):
 *  1. A refund is only credited when the funds were actually debited for the
 *     transaction — prevents refunds for transactions that never took money
 *     (e.g. a wallet check that failed after the transaction was created).
 *  2. The deterministic reference `REFUND-{internalReference}` combined with
 *     the unique constraint on ledger_entries.reference makes a double credit
 *     impossible: a second attempt violates the constraint and is reported as
 *     already-refunded instead of moving money twice.
 */
@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    @InjectRepository(LedgerEntry)
    private readonly ledgerRepo: Repository<LedgerEntry>,
    private readonly walletsService: WalletsService,
  ) {}

  async refundPurchase(params: {
    userId: string;
    amount: number;
    transactionId: string;
    internalReference: string;
    reason: string;
  }): Promise<RefundOutcome> {
    // Guard 1: only refund money that was actually taken.
    const debit = await this.ledgerRepo.findOne({
      where: { transactionId: params.transactionId, direction: LedgerDirection.DEBIT },
    });
    if (!debit) {
      this.logger.warn(
        `Refund requested for ${params.internalReference} but no debit entry exists — skipping credit`,
      );
      return 'no-debit';
    }

    // Guard 2: idempotent credit via the unique ledger reference.
    try {
      await this.walletsService.credit(
        params.userId,
        params.amount,
        LedgerEntryType.REFUND,
        `REFUND-${params.internalReference}`,
        params.reason,
        params.transactionId,
      );
      return 'refunded';
    } catch (error) {
      if (isDuplicateReferenceError(error)) {
        this.logger.log(`Refund for ${params.internalReference} was already credited — skipping`);
        return 'already-refunded';
      }
      throw error;
    }
  }
}

function isDuplicateReferenceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const asCode = error as { code?: string; driverError?: { code?: string } };
  if (asCode.code === '23505' || asCode.driverError?.code === '23505') return true;
  return (
    error.message.includes('duplicate key') &&
    error.message.includes('ledger_entries_reference')
  );
}
