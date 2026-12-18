import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AdminService } from '../services/admin.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { parsePagination } from '../../common/utils/pagination';
import { UserRole, TransactionStatus } from '@vtu/types';
import { UpdateUserRoleDto } from '../dto/user-role.dto';
import { normalizeRoles, primaryRole, rolesOf } from '../../users/user-roles';

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin')
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Get admin dashboard stats' })
  async getDashboard() {
    const stats = await this.adminService.getDashboardStats();
    return { success: true, data: stats };
  }

  @Get('users')
  @ApiOperation({ summary: 'Get all users' })
  async getUsers(
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @Query('search') search?: string,
  ) {
    const { page: safePage, limit: safeLimit } = parsePagination(page, limit);
    const result = await this.adminService.getUsers({
      page: safePage,
      limit: safeLimit,
      search,
    });
    return {
      success: true,
      data: result.users.map((u) => ({
        id: u.id, firstName: u.firstName, lastName: u.lastName, email: u.email, phone: u.phone, status: u.status, role: u.role, roles: rolesOf(u), createdAt: u.createdAt,
      })),
      meta: { total: result.total, page: safePage, limit: safeLimit },
    };
  }

  @Post('users/:id/suspend')
  @ApiOperation({ summary: 'Suspend a user' })
  async suspendUser(
    @Param('id') id: string,
    @CurrentUser() requester: { id: string; role: UserRole; roles?: UserRole[] },
  ) {
    await this.assertCanChangeAccountStatus(id, requester);
    await this.adminService.suspendUser(id);
    return { success: true, message: 'User suspended' };
  }

  @Post('users/:id/activate')
  @ApiOperation({ summary: 'Activate a user' })
  async activateUser(
    @Param('id') id: string,
    @CurrentUser() requester: { id: string; role: UserRole; roles?: UserRole[] },
  ) {
    await this.assertCanChangeAccountStatus(id, requester);
    await this.adminService.activateUser(id);
    return { success: true, message: 'User activated' };
  }

  /**
   * No admin may suspend or activate their own account, and only a super admin
   * may suspend or activate an admin or super admin account.
   */
  private async assertCanChangeAccountStatus(
    id: string,
    requester: { id: string; role: UserRole; roles?: UserRole[] },
  ): Promise<void> {
    if (id === requester.id) {
      throw new ForbiddenException('You cannot change your own account status');
    }
    const requesterRoles = rolesOf(requester);
    if (requesterRoles.includes(UserRole.SUPER_ADMIN)) return;
    const targetRoles = await this.adminService.getUserRoles(id);
    const targetIsPrivileged = targetRoles.some(
      (role) => role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN,
    );
    if (targetIsPrivileged) {
      throw new ForbiddenException('Only a super admin can change an admin account');
    }
  }

  @Patch('users/:id/role')
  @ApiOperation({ summary: 'Set the roles a user holds (elevate or demote staff)' })
  async changeUserRole(
    @Param('id') id: string,
    @Body() dto: UpdateUserRoleDto,
    @CurrentUser() requester: { id: string; role: UserRole; roles?: UserRole[] },
  ) {
    const id_ = id;
    if (id_ === requester.id) {
      throw new ForbiddenException('You cannot change your own role');
    }

    const requested = dto.roles ?? (dto.role ? [dto.role] : []);
    if (!requested.length) {
      throw new BadRequestException('Give at least one role');
    }
    const next = normalizeRoles(requested);
    const requesterRoles = rolesOf(requester);
    const isSuperAdmin = requesterRoles.includes(UserRole.SUPER_ADMIN);
    const isAdmin = isSuperAdmin || requesterRoles.includes(UserRole.ADMIN);

    // Who may hand out admin roles, and who may touch an admin account.
    const nextIsPrivileged = next.some(
      (role) => role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN,
    );
    if (nextIsPrivileged && !isSuperAdmin) {
      throw new ForbiddenException('Only a super admin can grant admin or super admin roles');
    }
    if (!isAdmin) {
      throw new ForbiddenException('Only an admin can change roles');
    }

    const target = await this.adminService.getUserRoles(id_);
    const targetIsPrivileged = target.some(
      (role) => role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN,
    );
    if (targetIsPrivileged && !isSuperAdmin) {
      throw new ForbiddenException('Only a super admin can change an admin account');
    }

    await this.adminService.changeUserRoles(id_, next, requester.id);
    return {
      success: true,
      data: { roles: next, role: primaryRole(next) },
      message: 'User roles updated. The user has been signed out everywhere.',
    };
  }

  @Get('users/:id/roles')
  @ApiOperation({ summary: 'Read the roles a user holds' })
  async getUserRoles(@Param('id') id: string) {
    return { success: true, data: await this.adminService.getUserRoles(id) };
  }

  @Get('users/:id/role-history')
  @ApiOperation({ summary: 'List recorded role changes for a user' })
  async getRoleHistory(@Param('id') id: string) {
    const history = await this.adminService.getRoleHistory(id);
    return { success: true, data: history };
  }

  @Get('transactions')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Get all transactions (admin, finance)' })
  async getTransactions(
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @Query('status') status?: TransactionStatus,
    @Query('search') search?: string,
  ) {
    const { page: safePage, limit: safeLimit } = parsePagination(page, limit);
    const result = await this.adminService.getTransactions({
      page: safePage,
      limit: safeLimit,
      status: status as TransactionStatus | undefined,
      search,
    });
    return {
      success: true,
      data: result.transactions,
      meta: { total: result.total, page: safePage, limit: safeLimit, hasNext: result.total > safePage * safeLimit },
    };
  }
}
