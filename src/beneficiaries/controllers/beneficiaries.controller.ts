import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { BeneficiariesService } from '../services/beneficiaries.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import {
  CreateBeneficiaryDto,
  UpdateBeneficiaryDto,
  createBeneficiarySchema,
  updateBeneficiarySchema,
} from '@vtu/validation';
import { BeneficiaryType } from '@vtu/types';

@ApiTags('Beneficiaries')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('beneficiaries')
export class BeneficiariesController {
  constructor(private readonly beneficiariesService: BeneficiariesService) {}

  @Get()
  @ApiOperation({ summary: 'List saved beneficiaries' })
  @ApiQuery({ name: 'type', required: false, enum: BeneficiaryType })
  async list(
    @CurrentUser('id') userId: string,
    @Query('type') type?: BeneficiaryType,
  ) {
    const beneficiaries = await this.beneficiariesService.list(userId, type);
    return { success: true, data: beneficiaries };
  }

  @Post()
  @ApiOperation({ summary: 'Create a beneficiary' })
  async create(
    @CurrentUser('id') userId: string,
    @Body(new ZodValidationPipe(createBeneficiarySchema)) dto: CreateBeneficiaryDto,
  ) {
    const beneficiary = await this.beneficiariesService.create(userId, dto);
    return { success: true, data: beneficiary };
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a beneficiary' })
  async update(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateBeneficiarySchema)) dto: UpdateBeneficiaryDto,
  ) {
    const beneficiary = await this.beneficiariesService.update(userId, id, dto);
    return { success: true, data: beneficiary };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a beneficiary' })
  async remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.beneficiariesService.remove(userId, id);
    return { success: true, message: 'Beneficiary deleted' };
  }
}
