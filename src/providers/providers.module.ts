import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Provider } from './entities/provider.entity';
import { ProviderRoutingService } from './services/provider-routing.service';

@Module({
  imports: [TypeOrmModule.forFeature([Provider])],
  providers: [ProviderRoutingService],
  exports: [ProviderRoutingService],
})
export class ProvidersModule {}
