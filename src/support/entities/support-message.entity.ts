import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

/** Who wrote a message in a support thread. */
export type SupportAuthorRole = 'CUSTOMER' | 'SUPPORT';

@Entity('support_messages')
@Index(['ticketId', 'createdAt'])
export class SupportMessage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  ticketId!: string;

  /** Author's user id (customer or agent). */
  @Column({ type: 'uuid' })
  authorId!: string;

  @Column({ type: 'varchar', length: 20 })
  authorRole!: SupportAuthorRole;

  @Column({ type: 'text' })
  body!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
