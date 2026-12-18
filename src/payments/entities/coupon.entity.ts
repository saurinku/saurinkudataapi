import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { bigintMoney } from '../../common/transformers/bigint-money.transformer';

export type CouponStatus = 'ACTIVE' | 'REDEEMED' | 'VOID' | 'EXPIRED';

/** FREE = given by admin. PURCHASED = paid for / bought through admin. */
export type CouponKind = 'FREE' | 'PURCHASED';

/**
 * A wallet funding coupon. Only an admin (or finance) can create one. It is
 * tied to the creator for accountability and, optionally, to one customer.
 */
@Entity('coupons')
@Index(['code'], { unique: true })
@Index(['assignedUserId'])
@Index(['createdByUserId'])
export class Coupon {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 32, unique: true })
  code!: string;

  @Column({ type: 'bigint', transformer: bigintMoney })
  amountKobo!: number;

  /** ACTIVE | REDEEMED | VOID | EXPIRED */
  @Column({ type: 'varchar', length: 20, default: 'ACTIVE' })
  status!: CouponStatus;

  /** FREE | PURCHASED */
  @Column({ type: 'varchar', length: 20, default: 'FREE' })
  kind!: CouponKind;

  /** Groups coupons made together in one bulk run. */
  @Column({ type: 'uuid', nullable: true })
  batchId!: string | null;

  /** Event name for a bulk run (for example: "Lagos Tech Expo"). */
  @Column({ type: 'varchar', length: 120, nullable: true })
  eventName!: string | null;

  /** When set, only this customer can redeem the coupon. */
  @Column({ type: 'uuid', nullable: true })
  assignedUserId!: string | null;

  /** Who generated the coupon (accountability record). */
  @Column({ type: 'uuid' })
  createdByUserId!: string;

  @Column({ type: 'varchar', length: 255 })
  createdByEmail!: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  createdByRole!: string | null;

  @Column({ type: 'uuid', nullable: true })
  redeemedByUserId!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  redeemedAt!: Date | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  redemptionReference!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  note!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
