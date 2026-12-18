import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

@Entity('reconciliation_records')
@Index(['transactionId'])
export class ReconciliationRecord {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  transactionId!: string;

  @Column({ type: 'varchar', length: 50, nullable: true })
  providerId!: string | null;

  @Column({ type: 'varchar', length: 20 })
  previousStatus!: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  providerStatus!: string | null;

  @Column({ type: 'varchar', length: 50 })
  actionTaken!: string;

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
