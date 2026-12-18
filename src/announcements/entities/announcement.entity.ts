import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import {
  AnnouncementDisplayType,
  AnnouncementTone,
} from '../announcement.constants';

/**
 * Admin-published announcement shown to users across the app.
 * Only one announcement is live at a time: publishing/activating one whose
 * window includes "now" deactivates the rest (see AnnouncementsService).
 */
@Entity('announcements')
export class Announcement {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 160 })
  title!: string;

  @Column({ type: 'text' })
  body!: string;

  @Index()
  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  /** Visual treatment: promo, general info, warning or outage. */
  @Column({ type: 'varchar', length: 20, default: 'INFO' })
  tone!: AnnouncementTone;

  /** ALL | NEW_USERS | one of ANNOUNCEMENT_SERVICES */
  @Column({ type: 'varchar', length: 20, default: 'ALL' })
  audience!: string;

  /** BANNER (top strip) | OVERLAY (dashboard modal) | SIDE (right panel). */
  @Column({ type: 'varchar', length: 20, default: 'BANNER' })
  displayType!: AnnouncementDisplayType;

  /** Optional media attached to the announcement (public URLs). */
  @Column({ type: 'varchar', length: 1000, nullable: true })
  imageUrl!: string | null;

  @Column({ type: 'varchar', length: 1000, nullable: true })
  videoUrl!: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  ctaLabel!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  ctaUrl!: string | null;

  /** Optional scheduling window. Null = always visible while active. */
  @Column({ type: 'timestamptz', nullable: true })
  startsAt!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  endsAt!: Date | null;

  /**
   * When true, a user who closes the banner never sees this announcement
   * again. When false (default), it returns on the next app load — the
   * original "always shows while it is on" behaviour.
   */
  @Column({ type: 'boolean', default: false })
  hideAfterDismiss!: boolean;

  @Column({ type: 'uuid', nullable: true })
  createdById!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
