import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { UserRole, UserStatus } from '@vtu/types';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 50 })
  firstName!: string;

  @Column({ type: 'varchar', length: 50 })
  lastName!: string;

  /** Public handle. Unique, lowercase, and used as the referral identity. */
  @Column({ type: 'varchar', length: 20, unique: true, nullable: true })
  username!: string | null;

  @Column({ type: 'varchar', length: 255, unique: true })
  email!: string;

  @Column({ type: 'varchar', length: 20, unique: true })
  phone!: string;

  @Column({ type: 'varchar', length: 255, select: false })
  passwordHash!: string;

  @Column({ type: 'varchar', length: 255, select: false, nullable: true })
  pinHash!: string | null;

  @Column({ type: 'int', default: 0 })
  pinAttempts!: number;

  @Column({ type: 'timestamptz', nullable: true, select: false })
  pinLockedUntil!: Date | null;

  @Column({
    type: 'enum',
    enum: UserStatus,
    default: UserStatus.PENDING_VERIFICATION,
  })
  status!: UserStatus;

  @Column({ type: 'boolean', default: false })
  emailVerified!: boolean;

  @Column({ type: 'boolean', default: false })
  phoneVerified!: boolean;

  /**
   * The strongest role the user holds. Kept in step with `roles` so older
   * code, the mobile app and plain SQL keep working.
   */
  @Column({
    type: 'enum',
    enum: UserRole,
    default: UserRole.CUSTOMER,
  })
  role!: UserRole;

  /** Every role the user holds. Null on rows made before multiple roles. */
  @Column('text', { array: true, nullable: true })
  roles!: UserRole[] | null;

  /**
   * Goes up by one on every role change. Each token carries the value it was
   * signed with, so an older token stops working as soon as the role changes.
   */
  @Column({ type: 'int', default: 0 })
  tokenVersion!: number;

  /** CBN wallet tier: 1 (BVN or NIN), 2 (BVN and NIN), 3 (full KYC). */
  @Column({ type: 'int', default: 1 })
  kycTier!: number;

  /**
   * True after any identity check or reserved account creation succeeds.
   * The BVN, NIN and date of birth are sent to the provider and are never
   * stored in the database.
   */
  @Column({ type: 'boolean', default: false })
  identityVerified!: boolean;

  @Column({ type: 'varchar', length: 20, unique: true, nullable: true })
  referralCode!: string | null;

  @Column({ type: 'uuid', nullable: true })
  referredByUserId!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastLoginAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
