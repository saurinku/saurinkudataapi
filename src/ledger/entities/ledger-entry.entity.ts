import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { LedgerDirection, LedgerEntryType } from '@vtu/types';
import { Wallet } from '../../wallets/entities/wallet.entity';
import { bigintMoney } from '../../common/transformers/bigint-money.transformer';

@Entity('ledger_entries')
@Index(['walletId', 'createdAt'])
@Index(['transactionId'])
// Unique reference makes every ledger movement (incl. refunds) idempotent at
// the database level — a duplicate credit attempt violates this constraint.
@Index('UQ_ledger_entries_reference', ['reference'], { unique: true })
export class LedgerEntry {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  walletId!: string;

  @ManyToOne(() => Wallet, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'walletId' })
  wallet!: Wallet;

  @Column({ type: 'uuid', nullable: true })
  transactionId!: string | null;

  @Column({ type: 'enum', enum: LedgerEntryType })
  type!: LedgerEntryType;

  @Column({ type: 'enum', enum: LedgerDirection })
  direction!: LedgerDirection;

  @Column({ type: 'bigint', transformer: bigintMoney })
  amount!: number; // Always positive, direction determines sign

  @Column({ type: 'bigint', transformer: bigintMoney })
  balanceBefore!: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  balanceAfter!: number;

  @Column({ type: 'varchar', length: 100 })
  reference!: string;

  @Column({ type: 'varchar', length: 500 })
  description!: string;

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
