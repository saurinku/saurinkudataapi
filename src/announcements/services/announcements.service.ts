import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { Announcement } from '../entities/announcement.entity';
import { AnnouncementView } from '../entities/announcement-view.entity';
import { User } from '../../users/entities/user.entity';
import { Transaction } from '../../transactions/entities/transaction.entity';
import { ServiceType } from '@vtu/types';
import {
  ANNOUNCEMENT_SERVICES,
  AnnouncementDisplayType,
  AnnouncementTone,
  NEW_USER_WINDOW_MS,
} from '../announcement.constants';

export interface AnnouncementInput {
  title: string;
  body: string;
  isActive?: boolean;
  tone?: string;
  audience?: string;
  displayType?: string;
  imageUrl?: string | null;
  videoUrl?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  startsAt?: string | Date | null;
  endsAt?: string | Date | null;
  hideAfterDismiss?: boolean;
  createdById?: string | null;
}

export interface AnnouncementSummary extends Announcement {
  seenCount: number;
  dismissedCount: number;
  createdByName: string | null;
}

const SELECTABLE_AUDIENCES = new Set<string>(ANNOUNCEMENT_SERVICES);

@Injectable()
export class AnnouncementsService {
  private readonly logger = new Logger(AnnouncementsService.name);

  constructor(
    @InjectRepository(Announcement)
    private readonly announcementRepo: Repository<Announcement>,
    @InjectRepository(AnnouncementView)
    private readonly viewRepo: Repository<AnnouncementView>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Transaction)
    private readonly transactionRepo: Repository<Transaction>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * The announcement to show this user right now, or null. Applies the
   * schedule window, audience targeting, per-user dismissal memory and
   * records a "seen" row for analytics.
   */
  async getActiveForUser(userId: string): Promise<Announcement | null> {
    const now = new Date();
    const candidates = await this.announcementRepo
      .createQueryBuilder('a')
      .where('a.isActive = :active', { active: true })
      .andWhere('(a.startsAt IS NULL OR a.startsAt <= :now)', { now })
      .andWhere('(a.endsAt IS NULL OR a.endsAt >= :now)', { now })
      .orderBy('a.createdAt', 'DESC')
      .limit(10)
      .getMany();

    if (!candidates.length) return null;

    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: ['id', 'createdAt'],
    });
    if (!user) return null;

    const dismissed = candidates.some((a) => a.hideAfterDismiss)
      ? await this.dismissedIds(userId, candidates.map((a) => a.id))
      : new Set<string>();

    for (const announcement of candidates) {
      if (announcement.hideAfterDismiss && dismissed.has(announcement.id)) continue;
      if (!(await this.matchesAudience(announcement.audience, userId, user.createdAt))) continue;
      await this.markSeen(announcement.id, userId);
      return announcement;
    }
    return null;
  }

  /** Admin list with per-announcement engagement counts and creator name. */
  async list(): Promise<AnnouncementSummary[]> {
    const announcements = await this.announcementRepo.find({
      order: { createdAt: 'DESC' },
    });
    if (!announcements.length) return [];

    const rows = await this.viewRepo
      .createQueryBuilder('v')
      .select('v.announcementId', 'announcementId')
      .addSelect('COUNT(*)', 'seen')
      .addSelect('COUNT(v.dismissedAt)', 'dismissed')
      .groupBy('v.announcementId')
      .getRawMany<{ announcementId: string; seen: string; dismissed: string }>();

    const stats = new Map(
      rows.map((row) => [
        row.announcementId,
        { seen: Number(row.seen), dismissed: Number(row.dismissed) },
      ]),
    );

    const creatorIds = [
      ...new Set(
        announcements
          .map((a) => a.createdById)
          .filter((id): id is string => !!id),
      ),
    ];
    const creators = creatorIds.length
      ? await this.userRepo.find({
          where: { id: In(creatorIds) },
          select: ['id', 'firstName', 'lastName'],
        })
      : [];
    const names = new Map(
      creators.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]),
    );

    return announcements.map((announcement) => ({
      ...announcement,
      seenCount: stats.get(announcement.id)?.seen ?? 0,
      dismissedCount: stats.get(announcement.id)?.dismissed ?? 0,
      createdByName: announcement.createdById
        ? (names.get(announcement.createdById) ?? null)
        : null,
    }));
  }

  async create(params: AnnouncementInput): Promise<Announcement> {
    const draft = this.buildDraft(params);

    if (draft.isActive && this.isLiveNow(draft)) {
      await this.deactivateAll();
    }

    const saved = await this.announcementRepo.save(
      this.announcementRepo.create(draft),
    );

    if (saved.isActive && this.isLiveNow(saved)) void this.broadcast(saved);
    return saved;
  }

  async update(id: string, patch: Partial<AnnouncementInput>): Promise<Announcement> {
    const announcement = await this.announcementRepo.findOne({ where: { id } });
    if (!announcement) throw new NotFoundException('Announcement not found');

    const wasLive = this.isLiveNow(announcement);
    this.applyPatch(announcement, patch);

    if (announcement.isActive && this.isLiveNow(announcement)) {
      await this.deactivateAll();
    }

    const saved = await this.announcementRepo.save(announcement);
    // Only notify when it newly goes live — edits of a live notice shouldn't
    // re-notify the whole user base.
    if (!wasLive && saved.isActive && this.isLiveNow(saved)) {
      void this.broadcast(saved);
    }
    return saved;
  }

  async remove(id: string): Promise<void> {
    const result = await this.announcementRepo.delete({ id });
    if (!result.affected) throw new NotFoundException('Announcement not found');
    await this.viewRepo.delete({ announcementId: id });
  }

  /** Records that the user closed the banner. */
  async dismiss(userId: string, announcementId: string): Promise<void> {
    const exists = await this.announcementRepo.findOne({
      where: { id: announcementId },
      select: ['id'],
    });
    if (!exists) throw new NotFoundException('Announcement not found');

    try {
      await this.viewRepo
        .createQueryBuilder()
        .insert()
        .values({
          id: randomUUID(),
          announcementId,
          userId,
          seenAt: new Date(),
          dismissedAt: new Date(),
        })
        .orUpdate(['dismissedAt'], ['announcementId', 'userId'])
        .execute();
    } catch (error) {
      // Dismissal memory is best-effort; never break the close button.
      this.logger.error(
        `Failed to record dismissal of ${announcementId} for ${userId}`,
        error as Error,
      );
    }
  }

  // ---- internals ----

  private buildDraft(params: AnnouncementInput): Partial<Announcement> {
    const startsAt = this.toDate(params.startsAt);
    const endsAt = this.toDate(params.endsAt);
    this.assertWindow(startsAt, endsAt);

    return {
      title: params.title.trim(),
      body: params.body.trim(),
      isActive: params.isActive !== false,
      tone: (params.tone ?? 'INFO') as AnnouncementTone,
      audience: params.audience ?? 'ALL',
      displayType: (params.displayType ?? 'BANNER') as AnnouncementDisplayType,
      imageUrl: this.nullableText(params.imageUrl),
      videoUrl: this.nullableText(params.videoUrl),
      ctaLabel: this.nullableText(params.ctaLabel),
      ctaUrl: this.nullableText(params.ctaUrl),
      startsAt,
      endsAt,
      hideAfterDismiss: params.hideAfterDismiss === true,
      createdById: params.createdById ?? null,
    };
  }

  private applyPatch(announcement: Announcement, patch: Partial<AnnouncementInput>): void {
    if (patch.title !== undefined) announcement.title = patch.title.trim();
    if (patch.body !== undefined) announcement.body = patch.body.trim();
    if (patch.tone !== undefined) announcement.tone = patch.tone as AnnouncementTone;
    if (patch.audience !== undefined) announcement.audience = patch.audience;
    if (patch.displayType !== undefined) {
      announcement.displayType = patch.displayType as AnnouncementDisplayType;
    }
    if (patch.imageUrl !== undefined) announcement.imageUrl = this.nullableText(patch.imageUrl);
    if (patch.videoUrl !== undefined) announcement.videoUrl = this.nullableText(patch.videoUrl);
    if (patch.ctaLabel !== undefined) announcement.ctaLabel = this.nullableText(patch.ctaLabel);
    if (patch.ctaUrl !== undefined) announcement.ctaUrl = this.nullableText(patch.ctaUrl);
    if (patch.hideAfterDismiss !== undefined) {
      announcement.hideAfterDismiss = patch.hideAfterDismiss;
    }
    if (patch.isActive !== undefined) announcement.isActive = patch.isActive;
    if (patch.startsAt !== undefined) announcement.startsAt = this.toDate(patch.startsAt);
    if (patch.endsAt !== undefined) announcement.endsAt = this.toDate(patch.endsAt);

    this.assertWindow(announcement.startsAt, announcement.endsAt);
  }

  private async matchesAudience(
    audience: string,
    userId: string,
    userCreatedAt: Date,
  ): Promise<boolean> {
    if (audience === 'ALL') return true;
    if (audience === 'NEW_USERS') {
      return new Date(userCreatedAt).getTime() >= Date.now() - NEW_USER_WINDOW_MS;
    }
    if (SELECTABLE_AUDIENCES.has(audience)) {
      const purchases = await this.transactionRepo.count({
        where: { userId, serviceType: audience as ServiceType },
      });
      return purchases > 0;
    }
    return false;
  }

  private async dismissedIds(userId: string, announcementIds: string[]): Promise<Set<string>> {
    const rows = await this.viewRepo.find({
      where: {
        userId,
        announcementId: In(announcementIds),
        dismissedAt: Not(IsNull()),
      },
      select: ['announcementId'],
    });
    return new Set(rows.map((row) => row.announcementId));
  }

  private async markSeen(announcementId: string, userId: string): Promise<void> {
    try {
      await this.viewRepo
        .createQueryBuilder()
        .insert()
        .values({ id: randomUUID(), announcementId, userId, seenAt: new Date() })
        .orIgnore()
        .execute();
    } catch (error) {
      this.logger.warn(
        `Failed to record view of ${announcementId} for ${userId}: ${(error as Error).message}`,
      );
    }
  }

  private async deactivateAll(): Promise<void> {
    await this.announcementRepo.update({ isActive: true }, { isActive: false });
  }

  /**
   * In-app copy in every user's notification bell. Push is deliberately not
   * fanned out to the whole user base here: that needs the background queue
   * (Redis), and thousands of per-user push calls must not run in a request.
   */
  private async broadcast(announcement: Announcement): Promise<void> {
    try {
      await this.dataSource.query(
        `INSERT INTO notifications (id, "userId", event, channel, title, body, metadata, "readAt", "createdAt")
         SELECT gen_random_uuid(), u.id, 'ANNOUNCEMENT', 'IN_APP', $1, $2, $3::jsonb, false, now()
         FROM users u`,
        [
          announcement.title,
          announcement.body,
          JSON.stringify({ announcementId: announcement.id }),
        ],
      );
    } catch (error) {
      this.logger.error(
        `Failed to broadcast announcement ${announcement.id} as notifications`,
        error as Error,
      );
    }
  }

  private isLiveNow(announcement: {
    isActive?: boolean;
    startsAt?: Date | null;
    endsAt?: Date | null;
  }): boolean {
    if (!announcement.isActive) return false;
    const now = Date.now();
    const startsAt = this.toDate(announcement.startsAt);
    const endsAt = this.toDate(announcement.endsAt);
    if (startsAt && startsAt.getTime() > now) return false;
    if (endsAt && endsAt.getTime() < now) return false;
    return true;
  }

  private toDate(value: string | Date | null | undefined): Date | null {
    if (value === undefined) return null;
    if (value === null) return null;
    if (value instanceof Date) return value;
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Invalid date supplied for the schedule');
    }
    return date;
  }

  private assertWindow(startsAt: Date | null, endsAt: Date | null): void {
    if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw new BadRequestException('End date must be after the start date');
    }
  }

  private nullableText(value: string | null | undefined): string | null {
    if (value === undefined || value === null) return null;
    const trimmed = value.trim();
    return trimmed.length ? trimmed : null;
  }
}
