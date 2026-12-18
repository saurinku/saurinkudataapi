import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SettingsService } from '../services/settings.service';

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
}
