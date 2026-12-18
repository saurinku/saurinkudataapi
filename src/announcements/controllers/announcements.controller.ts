import { Controller, Get, Post, Param, ParseUUIDPipe, HttpCode, HttpStatus, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AnnouncementsService } from '../services/announcements.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Announcements')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('announcements')
export class AnnouncementsController {
  constructor(private readonly announcementsService: AnnouncementsService) {}

  @Get('active')
  @ApiOperation({ summary: 'Get the announcement to show this user (null when none)' })
  async getActive(@CurrentUser('id') userId: string) {
    const announcement = await this.announcementsService.getActiveForUser(userId);
    return {
      success: true,
      data: announcement
        ? {
            id: announcement.id,
            title: announcement.title,
            body: announcement.body,
            tone: announcement.tone,
            displayType: announcement.displayType,
            imageUrl: announcement.imageUrl,
            videoUrl: announcement.videoUrl,
            ctaLabel: announcement.ctaLabel,
            ctaUrl: announcement.ctaUrl,
            hideAfterDismiss: announcement.hideAfterDismiss,
            startsAt: announcement.startsAt,
            endsAt: announcement.endsAt,
            createdAt: announcement.createdAt,
          }
        : null,
    };
  }

  @Post(':id/dismiss')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record that the user closed the announcement banner' })
  async dismiss(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.announcementsService.dismiss(userId, id);
    return { success: true };
  }
}
