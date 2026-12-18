import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

/**
 * One row per (announcement, user). Created the first time the user is shown
 * the announcement, stamped when they close it. Doubles as the seen/dismissed
 * analytics source and as the per-user dismissal memory.
 */
@Entity('announcement_views')
@Index(['announcementId', 'userId'], { unique: true })
@Index(['userId'])
export class AnnouncementView {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  announcementId!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  seenAt!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  dismissedAt!: Date | null;
}
