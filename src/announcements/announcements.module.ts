import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Announcement } from './entities/announcement.entity';
import { AnnouncementView } from './entities/announcement-view.entity';
import { User } from '../users/entities/user.entity';
import { Transaction } from '../transactions/entities/transaction.entity';
import { AnnouncementsService } from './services/announcements.service';
import { AnnouncementsController } from './controllers/announcements.controller';
import { AdminAnnouncementsController } from './controllers/admin-announcements.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Announcement, AnnouncementView, User, Transaction]),
  ],
  providers: [AnnouncementsService],
  controllers: [AnnouncementsController, AdminAnnouncementsController],
  exports: [AnnouncementsService],
})
export class AnnouncementsModule {}
