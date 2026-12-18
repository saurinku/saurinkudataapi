import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AnnouncementsService } from '../services/announcements.service';
import {
  CreateAnnouncementDto,
  UpdateAnnouncementDto,
} from '../dto/announcement.dto';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '@vtu/types';

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/announcements')
export class AdminAnnouncementsController {
  constructor(private readonly announcementsService: AnnouncementsService) {}

  @Get()
  @ApiOperation({ summary: 'List announcements (admin)' })
  async list() {
    const announcements = await this.announcementsService.list();
    return { success: true, data: announcements };
  }

  @Post()
  @ApiOperation({ summary: 'Publish an announcement (admin)' })
  async create(
    @Body() dto: CreateAnnouncementDto,
    @CurrentUser('id') adminId: string,
  ) {
    const announcement = await this.announcementsService.create({
      title: dto.title,
      body: dto.body,
      isActive: dto.isActive,
      tone: dto.tone,
      audience: dto.audience,
      displayType: dto.displayType,
      imageUrl: dto.imageUrl,
      videoUrl: dto.videoUrl,
      ctaLabel: dto.ctaLabel,
      ctaUrl: dto.ctaUrl,
      startsAt: dto.startsAt,
      endsAt: dto.endsAt,
      hideAfterDismiss: dto.hideAfterDismiss,
      createdById: adminId,
    });
    return { success: true, data: announcement };
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update or (de)activate an announcement (admin)' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAnnouncementDto,
  ) {
    const announcement = await this.announcementsService.update(id, dto);
    return { success: true, data: announcement };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete an announcement (admin)' })
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.announcementsService.remove(id);
    return { success: true, message: 'Announcement deleted' };
  }
}
