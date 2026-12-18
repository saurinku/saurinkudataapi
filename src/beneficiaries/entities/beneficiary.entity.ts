import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { BeneficiaryType } from '@vtu/types';

@Entity('beneficiaries')
@Index(['userId', 'type'])
export class Beneficiary {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @Column({ type: 'enum', enum: BeneficiaryType })
  type!: BeneficiaryType;

  @Column({ type: 'varchar', length: 100 })
  name!: string;

  @Column({ type: 'varchar', length: 50 })
  identifier!: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  providerCode!: string | null; // cable provider or disco code

  @Column({ type: 'varchar', length: 10, nullable: true })
  networkCode!: string | null; // for airtime/data beneficiaries

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
