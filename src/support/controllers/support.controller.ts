import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { SupportService } from '../services/support.service';
import { CreateSupportTicketDto, ReplySupportTicketDto } from '../dto/support.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Support')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('support/tickets')
export class SupportController {
  constructor(private readonly supportService: SupportService) {}

  @Get()
  @ApiOperation({ summary: 'List my support requests' })
  @ApiQuery({ name: 'status', required: false })
  async list(@CurrentUser('id') userId: string, @Query('status') status?: string) {
    const tickets = await this.supportService.listForUser(userId, status);
    return { success: true, data: tickets };
  }

  @Post()
  @ApiOperation({ summary: 'Open a support request' })
  async create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateSupportTicketDto,
  ) {
    const thread = await this.supportService.create(userId, dto);
    return { success: true, data: thread };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Read one of my support requests with its messages' })
  async get(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    const thread = await this.supportService.getForUser(userId, id);
    return { success: true, data: thread };
  }

  @Post(':id/messages')
  @ApiOperation({ summary: 'Reply on my support request' })
  async reply(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplySupportTicketDto,
  ) {
    const thread = await this.supportService.replyAsCustomer(userId, id, dto.message);
    return { success: true, data: thread };
  }

  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Close my support request' })
  async close(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    const ticket = await this.supportService.closeAsCustomer(userId, id);
    return { success: true, data: ticket };
  }
}
