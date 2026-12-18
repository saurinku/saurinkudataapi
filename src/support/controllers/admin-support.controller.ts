import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { UserRole } from '@vtu/types';
import { SupportService } from '../services/support.service';
import {
  ReplySupportTicketDto,
  UpdateSupportTicketStatusDto,
} from '../dto/support.dto';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.SUPPORT, UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/support/tickets')
export class AdminSupportController {
  constructor(private readonly supportService: SupportService) {}

  @Get()
  @ApiOperation({ summary: 'List support requests (admin)' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'search', required: false })
  async list(@Query('status') status?: string, @Query('search') search?: string) {
    const tickets = await this.supportService.listAll({ status, search });
    return { success: true, data: tickets };
  }

  @Get('stats')
  @ApiOperation({ summary: 'Support inbox counters (admin)' })
  async stats() {
    const open = await this.supportService.openCount();
    return { success: true, data: { open } };
  }

  @Get(':id/customer')
  @ApiOperation({ summary: 'Customer snapshot for a support request (admin)' })
  async customer(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.supportService.getCustomerSnapshot(id) };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Read a support request with its messages (admin)' })
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const thread = await this.supportService.getForAdmin(id);
    return { success: true, data: thread };
  }

  @Post(':id/messages')
  @ApiOperation({ summary: 'Reply to a customer (admin)' })
  async reply(
    @CurrentUser('id') adminId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplySupportTicketDto,
  ) {
    const thread = await this.supportService.replyAsAdmin(adminId, id, dto.message);
    return { success: true, data: thread };
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Change a support request status (admin)' })
  async updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSupportTicketStatusDto,
  ) {
    const ticket = await this.supportService.updateStatus(id, dto.status);
    return { success: true, data: ticket };
  }
}
