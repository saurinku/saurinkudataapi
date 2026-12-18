import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintMoney } from '../../common/transformers/bigint-money.transformer';

/**
 * Insurance option — mirrors a VTPass variation row under serviceID
 * "ui-insure" (third-party motor insurance).
 */
@Entity('insurance_options')
export class InsuranceOption {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** VTPass serviceID, e.g. "ui-insure". */
  @Column({ type: 'varchar', length: 50 })
  productCode!: string;

  /** VTPass variation_code — vehicle class (1 Private, 2 Commercial, …). */
  @Column({ type: 'varchar', length: 20 })
  variationCode!: string;

  @Column({ type: 'varchar', length: 100 })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  /** Provider-side price (kobo). */
  @Column({ type: 'bigint', transformer: bigintMoney })
  costPrice!: number;

  /** Platform selling price (kobo) — what the wallet is debited. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  sellingPrice!: number;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ type: 'int', default: 0 })
  displayOrder!: number;

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
