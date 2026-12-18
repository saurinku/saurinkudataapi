import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@vtu/types';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { FundingService } from '../services/funding.service';

/**
 * Monnify wallet funding checks for admin and support staff. Staff use these
 * when a customer says a bank transfer did not credit the wallet.
 */
@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.SUPPORT, UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE)
@Controller('admin/funding')
export class AdminFundingRequeryController {
  constructor(private readonly fundingService: FundingService) {}

  @Get('payments')
  @ApiOperation({ summary: 'List Monnify wallet funding payments for staff checks' })
  @ApiQuery({ name: 'status', required: false, description: 'OPEN, ALL, or one payment status' })
  @ApiQuery({ name: 'search', required: false, description: 'Reference, email, phone or name' })
  @ApiQuery({ name: 'limit', required: false })
  async list(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ) {
    const parsed = limit ? Number(limit) : 20;
    const data = await this.fundingService.listFundingPayments({
      status,
      search,
      limit: Number.isFinite(parsed) ? parsed : 20,
    });
    return { success: true, data };
  }

  @Post('payments/requery-pending')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Requery all pending Monnify funding payments now' })
  async requeryPending() {
    const data = await this.fundingService.requeryPendingMonnifyPayments();
    return { success: true, data };
  }

  @Post('payments/:id/requery')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Requery one Monnify funding payment now' })
  async requeryOne(@Param('id', ParseUUIDPipe) id: string) {
    const data = await this.fundingService.requeryMonnifyPaymentById(id);
    return { success: true, data };
  }

  @Post('users/:userId/requery')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Check Monnify transfers for one customer and credit any missed payment',
  })
  async requeryUser(@Param('userId', ParseUUIDPipe) userId: string) {
    const data = await this.fundingService.requeryMonnifyForUser(userId);
    return { success: true, data };
  }
}
