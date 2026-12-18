import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  JoinColumn,
  ManyToOne,
} from 'typeorm';
import { Currency, WalletStatus } from '@vtu/types';
import { User } from '../../users/entities/user.entity';
import { bigintMoney } from '../../common/transformers/bigint-money.transformer';

@Entity('wallets')
export class Wallet {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', unique: true })
  userId!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user!: User;

  @Column({ type: 'enum', enum: Currency, default: Currency.NGN })
  currency!: Currency;

  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  availableBalance!: number;

  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  ledgerBalance!: number;

  @Column({
    type: 'enum',
    enum: WalletStatus,
    default: WalletStatus.ACTIVE,
  })
  status!: WalletStatus;

  @Column({ type: 'int', default: 0 })
  version!: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
