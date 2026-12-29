import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ProviderStatus } from '@vtu/types';
import { Provider } from '../../providers/entities/provider.entity';
import {
  ProviderRoutingService,
  AggregatorRoutingSettings,
  ROUTABLE_SERVICES,
} from '../../providers/services/provider-routing.service';
import { BillPaymentProvider } from '../../providers/interfaces/bill-payment-provider.interface';

export interface ProviderBalanceRow {
  code: string;
  name: string;
  configured: boolean;
  balance: number | null;
  currency: string | null;
  error: string | null;
}

/**
 * Admin provider & product management (spec §35, §36).
 * Provider credentials (config) are never exposed to the UI.
 */
@Injectable()
export class AdminOpsService {
  constructor(
    @InjectRepository(Provider)
    private readonly providerRepo: Repository<Provider>,
    private readonly providerRouting: ProviderRoutingService,
  ) {}

  // ---- Providers (§35) ----

  async getProviders() {
    const providers = await this.providerRepo.find({ order: { priority: 'DESC', name: 'ASC' } });
    return providers.map((p) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      status: p.status,
      supportedServices: p.supportedServices ?? [],
      priority: p.priority,
      isDefault: p.isDefault,
      isActive: p.isActive,
      successRate: this.successRate(p.successCount, p.failureCount, p.timeoutCount),
      totals: {
        success: p.successCount,
        failure: p.failureCount,
        timeout: p.timeoutCount,
      },
      lastHealthCheckAt: p.lastHealthCheckAt,
      createdAt: p.createdAt,
    }));
  }

  /**
   * Live wallet float for each aggregator that supports a balance check.
   * Read-only calls to the provider APIs; nothing is stored.
   */
  async getProviderBalances(): Promise<ProviderBalanceRow[]> {
    const targets = [
      { code: 'pairgate', name: 'Pairgate' },
      { code: 'alrahuz', name: 'AlrahuzData' },
    ];
    return Promise.all(
      targets.map(async ({ code, name }): Promise<ProviderBalanceRow> => {
        const adapter = this.providerRouting.getAdapter(code);
        if (!adapter) {
          return { code, name, configured: false, balance: null, currency: null, error: 'Provider is not registered in the app.' };
        }
        const configurable = adapter as BillPaymentProvider & { isConfigured?: () => boolean };
        if (typeof configurable.isConfigured === 'function' && !configurable.isConfigured()) {
          return { code, name, configured: false, balance: null, currency: null, error: 'API credentials are not set on the server.' };
        }
        if (typeof adapter.getProviderBalance !== 'function') {
          return { code, name, configured: true, balance: null, currency: null, error: 'Balance check is not supported for this provider.' };
        }
        try {
          const result = await adapter.getProviderBalance();
          if (!result) {
            return { code, name, configured: true, balance: null, currency: null, error: 'Could not get the balance. Check the API key or the provider dashboard.' };
          }
          return { code, name, configured: true, balance: result.balance, currency: result.currency, error: null };
        } catch {
          return { code, name, configured: true, balance: null, currency: null, error: 'Could not reach the provider.' };
        }
      }),
    );
  }

  async updateProvider(
    id: string,
    dto: { status?: ProviderStatus; isActive?: boolean; priority?: number; isDefault?: boolean },
  ) {
    if (dto.priority !== undefined && (!Number.isInteger(dto.priority) || dto.priority < 0)) {
      throw new BadRequestException('Priority must be a non-negative integer');
    }
    if (dto.status !== undefined && !Object.values(ProviderStatus).includes(dto.status)) {
      throw new BadRequestException('Invalid provider status');
    }
    const provider = await this.providerRepo.findOne({ where: { id } });
    if (!provider) throw new NotFoundException('Provider not found');

    if (dto.status !== undefined) provider.status = dto.status;
    if (dto.isActive !== undefined) provider.isActive = dto.isActive;
    if (dto.priority !== undefined) provider.priority = dto.priority;
    if (dto.isDefault !== undefined) {
      if (dto.isDefault) {
        // Only one default provider at a time
        await this.providerRepo.update({ isDefault: true }, { isDefault: false });
      }
      provider.isDefault = dto.isDefault;
    }
    const saved = await this.providerRepo.save(provider);
    return {
      id: saved.id,
      name: saved.name,
      code: saved.code,
      status: saved.status,
      isActive: saved.isActive,
      priority: saved.priority,
      isDefault: saved.isDefault,
    };
  }

  private successRate(success: number, failure: number, timeout: number): number | null {
    const total = success + failure + timeout;
    if (total === 0) return null;
    return Math.round((success / total) * 1000) / 10;
  }

  // ---- Aggregator routing (per-service switch, §35) ----

  /**
   * Current per-service routing plus the aggregators an admin can actually
   * select (registered adapter + credentials present).
   */
  async getAggregatorRouting(): Promise<{
    routing: AggregatorRoutingSettings;
    available: Array<{ code: string; name: string }>;
  }> {
    const [routing, available] = await Promise.all([
      this.providerRouting.getRouting(),
      Promise.resolve(this.providerRouting.getAvailableAggregators()),
    ]);
    return { routing, available };
  }

  async updateAggregatorRouting(
    patch: Partial<Record<(typeof ROUTABLE_SERVICES)[number], string | null>>,
  ): Promise<AggregatorRoutingSettings> {
    for (const [service, code] of Object.entries(patch)) {
      if (!ROUTABLE_SERVICES.includes(service as (typeof ROUTABLE_SERVICES)[number])) {
        throw new BadRequestException(`Unknown service "${service}"`);
      }
      if (code !== null && code !== undefined && (typeof code !== 'string' || !code.trim())) {
        throw new BadRequestException(`Invalid aggregator code for ${service}`);
      }
    }
    try {
      return await this.providerRouting.updateRouting(patch);
    } catch (error) {
      // Domain errors from the routing service become 400s for the dashboard.
      const message = error instanceof Error ? error.message : 'Failed to update routing';
      throw new BadRequestException(message);
    }
  }

  /**
   * Aggregator selection-frequency analytics: which serving providers purchases
   * actually routed through, sorted by selection count descending.
   */
  getProviderSelectionStats(): ReturnType<ProviderRoutingService['getProviderSelectionStats']> {
    return this.providerRouting.getProviderSelectionStats();
  }

  /** Clear all selection-frequency analytics (admin reset). */
  resetProviderSelectionStats(): void {
    this.providerRouting.resetProviderSelectionStats();
  }
}
