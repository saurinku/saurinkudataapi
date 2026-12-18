import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { UserRole } from '@vtu/types';
import { SupportService } from '../services/support.service';
import { UpdateSupportLinesDto, WhatsappSupportRequestDto } from '../dto/support.dto';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Support')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('support')
export class SupportContactController {
  constructor(private readonly supportService: SupportService) {}

  @Get('contact')
  @ApiOperation({ summary: 'Support channels (WhatsApp lines) shown to customers' })
  async contact() {
    return { success: true, data: await this.supportService.getContact() };
  }

  @Post('whatsapp')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a support request to the routed WhatsApp line' })
  async whatsapp(
    @CurrentUser('id') userId: string,
    @Body() dto: WhatsappSupportRequestDto,
  ) {
    const handoff = await this.supportService.submitWhatsapp(userId, dto);
    return { success: true, data: handoff };
  }
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.SUPPORT, UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/support-settings')
export class AdminSupportSettingsController {
  constructor(private readonly supportService: SupportService) {}

  @Get()
  @ApiOperation({ summary: 'Get the support WhatsApp lines and today’s routing (admin)' })
  async get() {
    return { success: true, data: await this.supportService.getAdminSettings() };
  }

  @Patch()
  @ApiOperation({ summary: 'Set the support WhatsApp lines (admin)' })
  async update(@Body() dto: UpdateSupportLinesDto) {
    const settings = await this.supportService.updateLines(dto.whatsappNumbers);
    return { success: true, data: settings };
  }
}
