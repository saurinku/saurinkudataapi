import { Controller, Get, UseGuards, Query } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { WalletsService } from '../services/wallets.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { parsePagination } from '../../common/utils/pagination';

@ApiTags('Wallet')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('wallet')
export class WalletsController {
  constructor(private readonly walletsService: WalletsService) {}

  @Get()
  @ApiOperation({ summary: 'Get wallet balance' })
  async getBalance(@CurrentUser('id') userId: string) {
    const balance = await this.walletsService.getBalance(userId);
    return { success: true, data: balance };
  }

  @Get('ledger')
  @ApiOperation({ summary: 'Get wallet ledger entries' })
  async getLedger(
    @CurrentUser('id') userId: string,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
  ) {
    const { page: safePage, limit: safeLimit } = parsePagination(page, limit);
    const result = await this.walletsService.getLedger(userId, {
      page: safePage,
      limit: safeLimit,
    });
    return {
      success: true,
      data: result.entries,
      meta: {
        total: result.total,
        page: safePage,
        limit: safeLimit,
        hasNext: result.total > safePage * safeLimit,
      },
    };
  }
}
