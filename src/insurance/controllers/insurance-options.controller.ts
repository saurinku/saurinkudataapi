import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { ProviderRoutingService } from '../../providers/services/provider-routing.service';
import { ServiceType } from '@vtu/types';

interface CodeOption {
  code: string;
  name: string;
}

interface VTPassListResponse {
  code?: string;
  response_description?: string;
  content?: Array<Record<string, unknown>>;
}

const EMPTY = {
  colors: [] as CodeOption[],
  engineCapacities: [] as CodeOption[],
  states: [] as CodeOption[],
  lgas: [] as CodeOption[],
  brands: [] as CodeOption[],
  models: [] as CodeOption[],
};

function mapList(rows: Array<Record<string, unknown>> | undefined, codeKey: string, nameKey: string): CodeOption[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({ code: String(r[codeKey] ?? ''), name: String(r[nameKey] ?? '') }))
    .filter((r) => r.code && r.name);
}

/**
 * Serves the VTPass universal-insurance reference lists the purchase form
 * needs (colour / engine-capacity / state / LGA / make / model codes).
 */
@ApiTags('Insurance')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('insurance')
export class InsuranceOptionsController {
  private cache = new Map<string, { at: number; data: Array<Record<string, unknown>> }>();
  private static TTL = 60 * 60 * 1000; // reference data is stable — cache 1h

  constructor(private readonly providerRouting: ProviderRoutingService) {}

  private async fetchList(pathSuffix: string): Promise<Array<Record<string, unknown>>> {
    const cached = this.cache.get(pathSuffix);
    if (cached && Date.now() - cached.at < InsuranceOptionsController.TTL) {
      return cached.data;
    }
    try {
      const adapter = (await this.providerRouting.getProviderForService(ServiceType.INSURANCE)) as unknown as {
        opt?: (path: string) => Promise<VTPassListResponse>;
        getOptionList?: (path: string) => Promise<VTPassListResponse>;
        opts?: unknown;
      };
      // The VTPass adapter exposes a generic option-fetcher; other providers
      // (mock) return [] instead of throwing.
      const anyAdapter = adapter as unknown as {
        fetchUniversalInsuranceOptions?: (path: string) => Promise<VTPassListResponse>;
      };
      const json = (await anyAdapter.fetchUniversalInsuranceOptions?.(pathSuffix)) ?? { content: [] };
      const rows = Array.isArray(json.content) ? json.content : [];
      const data = rows as unknown as Array<Record<string, unknown>>;
      this.cache.set(pathSuffix, { at: Date.now(), data });
      return data;
    } catch {
      return [];
    }
  }

  @Get('vehicle-options')
  @ApiOperation({ summary: 'Vehicle reference lists (color, engine, state, LGA, make, model)' })
  @ApiQuery({ name: 'stateCode', required: false })
  async getVehicleOptions(@Query('stateCode') stateCode?: string) {
    const adapter = await this.providerRouting.getProviderForService(ServiceType.INSURANCE);
    const hasInsurance = typeof (adapter as { purchaseInsurance?: unknown }).purchaseInsurance === 'function';
    if (!hasInsurance) return { success: true, data: EMPTY };

    const [colors, engineCapacities, states, brands, lgas] = await Promise.all([
      this.fetchList('options/color'),
      this.fetchList('options/engine-capacity'),
      this.fetchList('options/state'),
      this.fetchList('options/brand'),
      stateCode ? this.fetchList(`options/lga/${encodeURIComponent(stateCode)}`) : Promise.resolve([]),
    ]);
    const makeCode = (brands[0] as { code?: string } | undefined)?.code;
    const models = makeCode ? await this.fetchList(`options/model/${encodeURIComponent(makeCode)}`) : [];

    const list = (rows: Array<Record<string, unknown>>, codeKeys: string[], nameKeys: string[]): CodeOption[] => {
      for (const ck of codeKeys) {
        for (const nk of nameKeys) {
          const mapped = mapList(rows, ck, nk);
          if (mapped.length > 0) return mapped;
        }
      }
      return [];
    };

    return {
      success: true,
      data: {
        colors: list(colors, ['ColourCode'], ['ColourName']),
        engineCapacities: list(engineCapacities, ['CapacityCode'], ['CapacityName']),
        states: list(states, ['StateCode'], ['StateName']),
        lgas: list(lgas, ['LGACode'], ['LGAName']),
        brands: list(brands, ['VehicleMakeCode'], ['VehicleMakeName']),
        models: list(models, ['VehicleModelCode'], ['VehicleModelName']),
      },
    };
  }
}
