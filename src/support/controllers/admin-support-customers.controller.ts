import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { UserRole } from '@vtu/types';
import { SupportService } from '../services/support.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

/**
 * Read-only customer lookup for support staff. They cannot open the admin
 * users page, so this gives them the same answers without a ticket.
 */
@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.SUPPORT, UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/support/customers')
export class AdminSupportCustomersController {
  constructor(private readonly supportService: SupportService) {}

  @Get()
  @ApiOperation({ summary: 'Find customers by phone, email or username (support)' })
  @ApiQuery({ name: 'query', required: true })
  async search(@Query('query') query?: string) {
    return { success: true, data: await this.supportService.searchCustomers(query ?? '') };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Customer balance and recent transactions (support)' })
  async customer(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.supportService.getCustomerSnapshotByUserId(id) };
  }
}
