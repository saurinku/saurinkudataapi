import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintMoney } from '../../common/transformers/bigint-money.transformer';

/**
 * Education product (WAEC result checker PIN family) — mirrors a VTPass
 * variation row under serviceID "waec"; other providers map to the same shape.
 */
@Entity('education_products')
export class EducationProduct {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** VTPass serviceID, e.g. "waec". */
  @Column({ type: 'varchar', length: 50 })
  productCode!: string;

  /** VTPass variation_code, e.g. "waecdirect". */
  @Column({ type: 'varchar', length: 50 })
  variationCode!: string;

  @Column({ type: 'varchar', length: 100 })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  /** Provider-side fixed price (naira). */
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
