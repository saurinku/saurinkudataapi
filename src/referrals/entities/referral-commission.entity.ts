import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';
import { ServiceType } from '@vtu/types';
import { bigintMoney } from '../../common/transformers/bigint-money.transformer';

export enum ReferralCommissionStatus {
  /** Row written, wallet credit not confirmed yet. */
  PENDING = 'PENDING',
  CREDITED = 'CREDITED',
  REVERSED = 'REVERSED',
  /** The purchase was refunded but the referrer's wallet did not have enough to take the commission back. */
  REVERSAL_PENDING = 'REVERSAL_PENDING',
}

/**
 * One commission earned by a referrer from a referred user's purchase.
 * Unique on transactionId: a purchase can pay at most one commission, no
 * matter how many events or retries touch it.
 */
@Entity('referral_commissions')
@Index(['referrerId', 'createdAt'])
@Index('UQ_referral_commissions_transaction', ['transactionId'], { unique: true })
@Index('UQ_referral_commissions_reference', ['reference'], { unique: true })
export class ReferralCommission {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** The user who receives the commission. */
  @Column({ type: 'uuid' })
  referrerId!: string;

  /** The referred user who made the purchase. */
  @Column({ type: 'uuid' })
  refereeId!: string;

  @Column({ type: 'uuid' })
  transactionId!: string;

  @Column({ type: 'enum', enum: ServiceType })
  serviceType!: ServiceType;

  /** What the customer paid for the purchase, in kobo. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  purchaseAmountKobo!: number;

  /** The realised margin on the purchase, in kobo. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  marginKobo!: number;

  /** Rate used, in basis points (1000 = 10%). */
  @Column({ type: 'int' })
  rateBasisPoints!: number;

  /** Commission paid, in kobo. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  amountKobo!: number;

  @Column({ type: 'enum', enum: ReferralCommissionStatus })
  status!: ReferralCommissionStatus;

  @Column({ type: 'varchar', length: 100 })
  reference!: string;

  @Column({ type: 'timestamptz', nullable: true })
  creditedAt!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  reversedAt!: Date | null;

  @Column({ type: 'text', nullable: true })
  reversalError!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
