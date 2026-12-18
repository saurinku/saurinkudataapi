import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { ServiceType, TransactionStatus } from '@vtu/types';
import { User } from '../../users/entities/user.entity';
import { Wallet } from '../../wallets/entities/wallet.entity';
import { bigintMoney } from '../../common/transformers/bigint-money.transformer';

@Entity('transactions')
@Index(['userId', 'createdAt'])
@Index(['status'])
@Index(['serviceType'])
@Index(['internalReference'], { unique: true })
@Index(['providerReference'])
export class Transaction {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user!: User;

  @Column({ type: 'uuid' })
  walletId!: string;

  @ManyToOne(() => Wallet, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'walletId' })
  wallet!: Wallet;

  @Column({ type: 'enum', enum: ServiceType })
  serviceType!: ServiceType;

  @Column({ type: 'varchar', length: 50, nullable: true })
  providerId!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  providerReference!: string | null;

  @Column({ type: 'varchar', length: 100, unique: true })
  internalReference!: string;

  @Column({ type: 'bigint', transformer: bigintMoney })
  amount!: number; // in kobo

  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  fee!: number; // in kobo

  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  discount!: number; // in kobo

  @Column({ type: 'bigint', transformer: bigintMoney })
  totalAmount!: number; // in kobo, amount + fee - discount

  @Column({
    type: 'enum',
    enum: TransactionStatus,
    default: TransactionStatus.PENDING,
  })
  status!: TransactionStatus;

  @Column({ type: 'jsonb', nullable: true })
  requestPayload!: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true })
  responsePayload!: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  failureReason!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  completedAt!: Date | null;
}
