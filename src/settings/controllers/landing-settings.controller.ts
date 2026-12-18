import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsString } from 'class-validator';
import { SettingsService } from '../services/settings.service';

class TrackLandingEventDto {
  @IsString()
  @IsIn(['view', 'click', 'signup'])
  event!: 'view' | 'click' | 'signup';
}

@ApiTags('Settings')
@Controller('settings/landing')
export class LandingSettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Get landing page settings' })
  async get() {
    const data = await this.settingsService.getLandingSettings();
    return { success: true, data };
  }

  @Post('track')
  @ApiOperation({ summary: 'Track a landing page event' })
  async track(@Body() dto: TrackLandingEventDto) {
    const data = await this.settingsService.trackLandingEvent(dto.event);
    return { success: true, data };
  }
}
