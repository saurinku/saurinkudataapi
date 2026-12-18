import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { TicketPriority, TicketStatus } from '@vtu/types';

/**
 * A customer support request. The conversation itself lives in
 * SupportMessage rows so agents and customers can keep replying.
 */
@Entity('support_tickets')
@Index(['userId', 'createdAt'])
export class SupportTicket {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** Human-quotable reference, e.g. TKT-9F2A8C10. */
  @Column({ type: 'varchar', length: 20, unique: true })
  ticketNumber!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @Column({ type: 'varchar', length: 160 })
  subject!: string;

  @Column({ type: 'varchar', length: 20, default: 'OTHER' })
  category!: string;

  @Index()
  @Column({ type: 'varchar', length: 20, default: TicketStatus.OPEN })
  status!: TicketStatus;

  @Column({ type: 'varchar', length: 20, default: TicketPriority.MEDIUM })
  priority!: TicketPriority;

  /** Sort key for both inboxes; updated on every reply. */
  @Column({ type: 'timestamptz', default: () => 'now()' })
  lastMessageAt!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  closedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
