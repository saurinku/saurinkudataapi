import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

export enum ReferralTrigger {
  REGISTRATION = 'REGISTRATION',
  FIRST_PURCHASE = 'FIRST_PURCHASE',
}

/**
 * One referral bonus payout. Immutable; unique on (refereeId, trigger)
 * prevents paying the same bonus twice (spec §28: prevent repeated claims).
 */
@Entity('referral_awards')
@Index(['referrerId', 'createdAt'])
@Index('UQ_referral_awards_referee_trigger', ['refereeId', 'trigger'], { unique: true })
export class ReferralAward {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** The user who receives the bonus. */
  @Column({ type: 'uuid' })
  referrerId!: string;

  /** The referred user whose action triggered the award. */
  @Column({ type: 'uuid' })
  refereeId!: string;

  @Column({ type: 'enum', enum: ReferralTrigger })
  trigger!: ReferralTrigger;

  /** Bonus amount in kobo. */
  @Column({ type: 'bigint' })
  amount!: number;

  @Column({ type: 'varchar', length: 100 })
  reference!: string;

  @Column({ type: 'timestamptz', nullable: true })
  creditedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
