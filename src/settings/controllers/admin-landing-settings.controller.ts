import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { UserRole } from '@vtu/types';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { SettingsService } from '../services/settings.service';

class UpdateLandingSettingsDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  mobileAppDownloadUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  androidDownloadUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  iosDownloadUrl?: string;

  @IsOptional()
  @IsBoolean()
  showMobileAppSection?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  heroTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  heroSubtitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  announcementText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  ctaTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  ctaSubtitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  servicesIntro?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  faqIntro?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  seoTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  seoDescription?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  seoImage?: string;
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/landing-settings')
export class AdminLandingSettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Get landing page settings (admin)' })
  async get() {
    const data = await this.settingsService.getLandingSettings();
    return { success: true, data };
  }

  @Get('analytics')
  @ApiOperation({ summary: 'Get landing page analytics (admin)' })
  async analytics() {
    const data = await this.settingsService.getLandingAnalytics();
    return { success: true, data };
  }

  @Post()
  @ApiOperation({ summary: 'Update landing page settings (admin)' })
  async update(@Body() dto: UpdateLandingSettingsDto) {
    const data = await this.settingsService.updateLandingSettings({
      mobileAppDownloadUrl: dto.mobileAppDownloadUrl,
      androidDownloadUrl: dto.androidDownloadUrl,
      iosDownloadUrl: dto.iosDownloadUrl,
      showMobileAppSection: dto.showMobileAppSection,
      heroTitle: dto.heroTitle,
      heroSubtitle: dto.heroSubtitle,
      announcementText: dto.announcementText,
      ctaTitle: dto.ctaTitle,
      ctaSubtitle: dto.ctaSubtitle,
      servicesIntro: dto.servicesIntro,
      faqIntro: dto.faqIntro,
      seoTitle: dto.seoTitle,
      seoDescription: dto.seoDescription,
      seoImage: dto.seoImage,
    });
    return { success: true, data };
  }
}
