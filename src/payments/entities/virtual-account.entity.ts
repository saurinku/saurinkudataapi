import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

/**
 * A static bank-transfer account (NUBAN) issued by Monnify for a
 * customer's wallet. Money sent to this account funds the wallet.
 */
@Entity('virtual_accounts')
@Index(['provider', 'accountNumber'], { unique: true })
@Index(['provider', 'accountReference'])
@Index(['accountNumber'])
export class VirtualAccount {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @Column({ type: 'uuid' })
  walletId!: string;

  /** monnify */
  @Column({ type: 'varchar', length: 30 })
  provider!: string;

  @Column({ type: 'varchar', length: 20 })
  accountNumber!: string;

  @Column({ type: 'varchar', length: 120 })
  bankName!: string;

  @Column({ type: 'varchar', length: 150 })
  accountName!: string;

  /** Our reference sent to the provider to match incoming transfers. */
  @Column({ type: 'varchar', length: 100 })
  accountReference!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  providerReference!: string | null;

  @Column({ type: 'varchar', length: 20, default: 'ACTIVE' })
  status!: string;

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
