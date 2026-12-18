import { Module, Global } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformSetting } from './entities/platform-setting.entity';
import { SettingsService } from './services/settings.service';
import { LandingSettingsController } from './controllers/landing-settings.controller';
import { AdminLandingSettingsController } from './controllers/admin-landing-settings.controller';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([PlatformSetting])],
  controllers: [LandingSettingsController, AdminLandingSettingsController],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}
