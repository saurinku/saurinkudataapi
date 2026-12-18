import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { UserRole } from '@vtu/types';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { SettingsService } from '../../settings/services/settings.service';

class UpdateFundingMethodsDto {
  @IsOptional()
  @IsBoolean()
  bankTransfer?: boolean;

  @IsOptional()
  @IsBoolean()
  dynamicAccount?: boolean;

  @IsOptional()
  @IsBoolean()
  coupon?: boolean;

  @IsOptional()
  @IsBoolean()
  online?: boolean;
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/funding-methods')
export class AdminFundingMethodsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Get which wallet funding methods are on (admin)' })
  async getMethods() {
    const data = await this.settingsService.getFundingMethods();
    return { success: true, data };
  }

  @Post()
  @ApiOperation({ summary: 'Turn wallet funding methods on or off (admin)' })
  async updateMethods(@Body() dto: UpdateFundingMethodsDto) {
    const data = await this.settingsService.updateFundingMethods({
      bankTransfer: dto.bankTransfer,
      dynamicAccount: dto.dynamicAccount,
      coupon: dto.coupon,
      online: dto.online,
    });
    return { success: true, data };
  }
}
