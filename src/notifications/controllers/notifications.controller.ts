import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Body,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { NotificationsService } from '../services/notifications.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { parsePagination } from '../../common/utils/pagination';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import {
  registerPushTokenSchema,
  RegisterPushTokenDto,
} from '@vtu/validation';
import { PushService } from '../services/push.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notificationsService: NotificationsService,
    private readonly pushService: PushService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List notifications' })
  async list(
    @CurrentUser('id') userId: string,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
  ) {
    const { page: safePage, limit: safeLimit } = parsePagination(page, limit, { page: 1, limit: 20, maxLimit: 50 });
    const result = await this.notificationsService.list(userId, {
      page: safePage,
      limit: safeLimit,
    });
    return {
      success: true,
      data: result.notifications,
      meta: {
        total: result.total,
        page: safePage,
        limit: safeLimit,
        unread: await this.notificationsService.unreadCount(userId),
      },
    };
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark a notification as read' })
  async markRead(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.notificationsService.markRead(userId, id);
    return { success: true };
  }

  @Post('push-tokens')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Register a device push token (upsert)' })
  async registerPushToken(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(registerPushTokenSchema)) dto: RegisterPushTokenDto,
  ) {
    await this.pushService.registerToken(userId, dto);
    return { success: true };
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark all notifications as read' })
  async markAllRead(@CurrentUser('id') userId: string) {
    await this.notificationsService.markAllRead(userId);
    return { success: true };
  }
}
