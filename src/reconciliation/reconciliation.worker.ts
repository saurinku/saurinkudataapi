import { WorkerHost, Processor, InjectQueue } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { RECONCILIATION_QUEUE } from '../jobs/jobs.module';
import { ReconciliationService } from './services/reconciliation.service';
import { FundingService } from '../payments/services/funding.service';

const SWEEP_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes

@Processor(RECONCILIATION_QUEUE)
@Injectable()
export class ReconciliationWorker extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(ReconciliationWorker.name);

  constructor(
    private readonly reconciliationService: ReconciliationService,
    private readonly fundingService: FundingService,
    @InjectQueue(RECONCILIATION_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  /** Register the repeatable sweep job (idempotent). */
  async onModuleInit(): Promise<void> {
    await this.queue.add(
      'reconcile-pending',
      {},
      {
        repeat: { every: SWEEP_INTERVAL_MS },
        jobId: 'reconcile-pending-scheduler',
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
    await this.queue.add(
      'requery-funding-pending',
      {},
      {
        repeat: { every: SWEEP_INTERVAL_MS },
        jobId: 'requery-funding-pending-scheduler',
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
    this.logger.log('Reconciliation and Monnify funding requery jobs scheduled (every 5 minutes)');
  }

  async process(job: Job): Promise<unknown> {
    this.logger.log(`Processing job ${job.name} (#${job.id})`);
    switch (job.name) {
      case 'reconcile-pending': {
        const reconciled = await this.reconciliationService.reconcilePendingTransactions();
        const staleFunding = await this.fundingService.expireStaleDynamicAccounts();
        return { ...reconciled, staleFunding };
      }
      case 'requery-funding-pending':
        return this.fundingService.requeryPendingMonnifyPayments();
      case 'reconcile-one':
        return this.reconciliationService.reconcileOne(job.data['transactionId'] as string);
      default:
        this.logger.warn(`Unknown job name: ${job.name}`);
        return null;
    }
  }
}
