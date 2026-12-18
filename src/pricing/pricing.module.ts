import { Global, Module } from '@nestjs/common';
import { PricingController } from './controllers/pricing.controller';
import { PricingPublicController } from './controllers/pricing-public.controller';
import { PricingService } from './services/pricing.service';

/**
 * Global: every purchase path (airtime, data, cable, electricity, education)
 * prices through the same policy, so one markup change applies everywhere.
 */
@Global()
@Module({
  controllers: [PricingController, PricingPublicController],
  providers: [PricingService],
  exports: [PricingService],
})
export class PricingModule {}
