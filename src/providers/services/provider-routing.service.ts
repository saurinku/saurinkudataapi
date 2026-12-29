import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Provider } from '../entities/provider.entity';
import { ProviderStatus, ServiceType, ProviderTransactionResult } from '@vtu/types';
import { BillPaymentProvider } from '../interfaces/bill-payment-provider.interface';
import { VTPassAdapter } from '../adapters/vtpass/vtpass.adapter';
import { PairgateAdapter } from '../adapters/pairgate/pairgate.adapter';
import { AlrahuzAdapter } from '../adapters/alrahuz/alrahuz.adapter';
import { SettingsService } from '../../settings/services/settings.service';

/**
 * Per-service aggregator routing override, stored in platform_settings.
 * Maps each billable service to the provider code that should serve it.
 */
export interface AggregatorRoutingSettings {
  AIRTIME: string | null;
  DATA: string | null;
  CABLE: string | null;
  ELECTRICITY: string | null;
  EDUCATION: string | null;
  INSURANCE: string | null;
}

export const ROUTING_SETTINGS_KEY = 'aggregator_routing';

export const DEFAULT_ROUTING: AggregatorRoutingSettings = {
  AIRTIME: null,
  DATA: null,
  CABLE: null,
  ELECTRICITY: null,
  EDUCATION: null,
  INSURANCE: null,
};

export const ROUTABLE_SERVICES: Array<'AIRTIME' | 'DATA' | 'CABLE' | 'ELECTRICITY' | 'EDUCATION' | 'INSURANCE'> = [
  'AIRTIME',
  'DATA',
  'CABLE',
  'ELECTRICITY',
  'EDUCATION',
  'INSURANCE',
];

/**
 * Analytics row tracking how often each aggregator is selected as the
 * serving provider, across all billable services.
 */
export interface ProviderSelectionStats {
  providerCode: string;
  selectionCount: number;
  lastSelectedAt: string | null;
  servicesSelected: ServiceType[];
}

const SELECTION_ANALYTICS_KEY = 'provider_selection_analytics';

@Injectable()
export class ProviderRoutingService {
  private readonly logger = new Logger(ProviderRoutingService.name);
  /** Provider code → adapter instance. Adapters are cheap; build once. */
  private readonly adapters: Map<string, BillPaymentProvider> = new Map();
  private routingCache: AggregatorRoutingSettings | null = null;
  /** Cached selection analytics; persisted across requests via SettingsService. */
  private selectionStats: ProviderSelectionStats[] = [];

  constructor(
    @InjectRepository(Provider)
    private readonly providerRepo: Repository<Provider>,
    private readonly configService: ConfigService,
    private readonly settingsService: SettingsService,
  ) {
    // Mock provider removed - using real aggregators only
    this.adapters.set(
      'vtpass',
      new VTPassAdapter({
        baseUrl: this.configService.get<string>('aggregators.vtpassBaseUrl', 'https://sandbox.vtpass.com/api'),
        apiKey: this.configService.get<string>('aggregators.vtpassApiKey', ''),
        secretKey: this.configService.get<string>('aggregators.vtpassSecretKey', ''),
        publicKey: this.configService.get<string>('aggregators.vtpassPublic', ''),
      }),
    );
    this.adapters.set(
      'pairgate',
      new PairgateAdapter({
        baseUrl: this.configService.get<string>('aggregators.pairgateBaseUrl', 'https://pairgate.com/api/v1'),
        apiKey: this.configService.get<string>('aggregators.pairgateApiKey', ''),
        testMode: this.configService.get<boolean>('aggregators.pairgateTestMode', false),
      }),
    );
    this.adapters.set(
      'alrahuz',
      new AlrahuzAdapter({
        baseUrl: this.configService.get<string>(
          'aggregators.alrahuzBaseUrl',
          'https://alrahuzdata.com.ng/api',
        ),
        apiKey: this.configService.get<string>('aggregators.alrahuzApiKey', ''),
      }),
    );
    // Hydrate cached selection analytics from the settings store; fire-and-
    // forget so startup is not blocked on a settings read.
    void this.loadSelectionStats();
  }

  /** Load persisted selection analytics into the in-memory cache. */
  private async loadSelectionStats(): Promise<void> {
    try {
      const stored = await this.settingsService.get<ProviderSelectionStats[]>(
        SELECTION_ANALYTICS_KEY,
      );
      if (Array.isArray(stored)) this.selectionStats = stored;
    } catch (error) {
      this.logger.debug(`No saved selection analytics found: ${error}`);
    }
  }

  /** Persist selection analytics to the settings store. Never throws. */
  private saveSelectionStats(): void {
    void this.settingsService
      .set(
        SELECTION_ANALYTICS_KEY,
        this.selectionStats,
        'Aggregator provider selection frequency analytics',
      )
      .catch((error) => {
        this.logger.warn(`Failed to save selection analytics: ${error}`);
      });
  }

  // ─── Adapter registry ──────────────────────────────────────────

  registerAdapter(code: string, adapter: BillPaymentProvider): void {
    this.adapters.set(code, adapter);
  }

  getAdapter(code: string): BillPaymentProvider | undefined {
    return this.adapters.get(code);
  }

  /** Aggregators that exist in code AND have credentials configured. */
  getAvailableAggregators(): Array<{ code: string; name: string }> {
    const names: Record<string, string> = {

      vtpass: 'VTPass',
      pairgate: 'Pairgate',
      alrahuz: 'AlrahuzData',
    };
    const available: Array<{ code: string; name: string }> = [];
    for (const [code, adapter] of this.adapters) {
      const configurable = adapter as BillPaymentProvider & { isConfigured?: () => boolean };
      if (typeof configurable.isConfigured === 'function' && !configurable.isConfigured()) {
        continue; // no credentials — not selectable
      }
      available.push({ code, name: names[code] ?? code });
    }
    return available;
  }

  // ─── Routing settings (dashboard-controlled) ───────────────────

  async getRouting(): Promise<AggregatorRoutingSettings> {
    if (this.routingCache) return this.routingCache;
    const stored = await this.settingsService.get<AggregatorRoutingSettings>(ROUTING_SETTINGS_KEY);
    // Honour the dashboard's per-service selection; null means priority fallback.
    this.routingCache = { ...DEFAULT_ROUTING, ...(stored ?? {}) };
    return this.routingCache;
  }

  /**
   * Update the per-service aggregator selection. Setting a service to a code
   * that has no adapter or is inactive is rejected; `null` reverts to
   * priority-based selection.
   */
  async updateRouting(
    patch: Partial<Record<'AIRTIME' | 'DATA' | 'CABLE' | 'ELECTRICITY' | 'EDUCATION' | 'INSURANCE', string | null>>,
  ): Promise<AggregatorRoutingSettings> {
    const current = await this.getRouting();
    const next: AggregatorRoutingSettings = { ...current };

    for (const service of ROUTABLE_SERVICES) {
      if (!(service in patch)) continue;
      const code = patch[service];
      if (code === null || code === undefined) {
        next[service] = null;
        continue;
      }
      const adapter = this.adapters.get(code);
      if (!adapter) {
        throw new Error(`No adapter is registered for aggregator "${code}"`);
      }
      const configurable = adapter as BillPaymentProvider & { isConfigured?: () => boolean };
      if (typeof configurable.isConfigured === 'function' && !configurable.isConfigured()) {
        throw new Error(`Aggregator "${code}" has no API credentials configured on the server`);
      }
      const providerRow = await this.providerRepo.findOne({ where: { code } });
      if (!providerRow) {
        throw new Error(`Aggregator "${code}" is not registered on the platform`);
      }
      // Actually save the new provider code to the routing settings
      next[service] = code;
    }

    this.routingCache = next;
    await this.settingsService.set(ROUTING_SETTINGS_KEY, next);
    return next;
  }

  /**
   * Resolve the adapter for a service. Dashboard override wins; otherwise the
   * highest-priority active, UP provider that supports the service; since the
   * mock provider has been removed, fall through to priority selection.
   */
  async getProviderForService(serviceType: ServiceType): Promise<BillPaymentProvider> {
    const routing = await this.getRouting();
    const override = routing[serviceType as keyof AggregatorRoutingSettings];
    console.log(`Provider routing for ${serviceType}: override=${override}, full routing=${JSON.stringify(routing)}`);
  
    if (override) {
      const adapter = this.adapters.get(override);
      if (adapter) return adapter;
      // Override points at a stale/unconfigured adapter — fall through to
      // priority selection rather than failing every request.
      this.logger.warn(
        `Routing override "${override}" for ${serviceType} has no live adapter; using priority fallback`,
      );
    }

    const providers = await this.providerRepo.find({
      where: {
        isActive: true,
        status: ProviderStatus.UP,
      },
      order: { priority: 'DESC' },
    });

    // Prefer the first provider that supports the service AND whose adapter
    // is actually configured — a registered-but-credential-less aggregator
    // must not hijack traffic (falls through to the next priority).
    for (const candidate of providers) {
      if (!candidate.supportedServices?.includes(serviceType)) continue;
      const adapter = this.adapters.get(candidate.code);
      if (!adapter) {
        this.logger.warn(`No adapter registered for provider: ${candidate.code} — skipping`);
        continue;
      }
      const configurable = adapter as BillPaymentProvider & { isConfigured?: () => boolean };
      if (typeof configurable.isConfigured === 'function' && !configurable.isConfigured()) {
        continue;
      }
      return adapter;
    }

    // No matching provider found
    throw new Error(`No adapter configured for ${serviceType}. Configure VTPass or another aggregator credentials.`);
  }

  /**
   * Resolve the aggregator actually serving a service right now — the dashboard
   * override when one is set, otherwise the priority-selected active, UP
   * provider. Returns null when no aggregator can serve the service.
   *
   * Unlike getProviderForService (which falls back to the mock adapter so dev
   * never hard-fails), catalogue consumers use this so the UI shows exactly the
   * routed aggregator's own catalogue and never local DB rows, mirroring what
   * executePurchase will really use.
   */
  async getServingProvider(
    serviceType: ServiceType,
  ): Promise<{ code: string; adapter: BillPaymentProvider } | null> {
    const routing = await this.getRouting();
    const override = routing[serviceType as keyof AggregatorRoutingSettings];

    if (override) {
      const adapter = this.adapters.get(override);
      if (adapter) return { code: override, adapter };
      this.logger.warn(
        `Routing override "${override}" for ${serviceType} has no live adapter; using priority fallback`,
      );
    }

    const providers = await this.providerRepo.find({
      where: { isActive: true, status: ProviderStatus.UP },
      order: { priority: 'DESC' },
    });
    for (const candidate of providers) {
      if (!candidate.supportedServices?.includes(serviceType)) continue;
      const adapter = this.adapters.get(candidate.code);
      if (!adapter) continue;
      const configurable = adapter as BillPaymentProvider & { isConfigured?: () => boolean };
      if (typeof configurable.isConfigured === 'function' && !configurable.isConfigured()) {
        continue;
      }
      return { code: candidate.code, adapter };
    }
    return null;
  }

  async getActiveProviders(): Promise<Provider[]> {
    return this.providerRepo.find({
      where: { isActive: true },
      order: { priority: 'DESC' },
    });
  }

  async getProviderStats(): Promise<Provider[]> {
    return this.providerRepo.find({
      order: { successCount: 'DESC' },
    });
  }

  /**
   * Resolve the provider CODE for a service (mirror of getProviderForService)
   * so outcomes can be attributed on the dashboard.
   */
  private async resolveProviderCode(serviceType: ServiceType): Promise<string | undefined> {
    const routing = await this.getRouting();
    const override = routing[serviceType as keyof AggregatorRoutingSettings];
    if (override) return override;

    const providers = await this.providerRepo.find({
      where: { isActive: true, status: ProviderStatus.UP },
      order: { priority: 'DESC' },
    });
    const candidate = providers.find(
      (p) => p.supportedServices?.includes(serviceType) && this.adapters.has(p.code),
    );
    return candidate?.code ?? undefined;
  }

  /**
   * Run a purchase against the routed aggregator and record the outcome for
   * the dashboard's reliability stats. Purchases go through this wrapper;
   * verifications (cheap, read-only) do not need tracking.
   */
  async executePurchase(
    serviceType: ServiceType,
    op: (adapter: BillPaymentProvider) => Promise<ProviderTransactionResult>,
  ): Promise<ProviderTransactionResult> {
    const code = await this.resolveProviderCode(serviceType);
    const adapter = await this.getProviderForService(serviceType);
    if (code) this.recordProviderSelection(serviceType, code);
    try {
      const result = await op(adapter);
      await this.recordOutcome(code, this.outcomeFromResult(result));
      // Keep the aggregator code with the result so reconciliation requeries
      // the provider that handled the purchase, even after routing changes.
      return code ? { ...result, providerCode: code } : result;
    } catch (error) {
      // The call itself blew up (network/timeout) — count it against the
      // aggregator's reliability and rethrow so the service marks UNKNOWN.
      await this.recordOutcome(code, 'TIMEOUT');
      throw error;
    }
  }

  // ─── Provider health stats ─────────────────────────────────────

  /**
   * Record a purchase outcome against the provider row so the dashboard
   * shows real reliability numbers. Never throws — stats must not break
   * the purchase flow.
   */
  async recordOutcome(
    providerCode: string | undefined,
    outcome: 'SUCCESS' | 'FAILURE' | 'TIMEOUT' | 'UNKNOWN',
  ): Promise<void> {
    if (!providerCode || !this.adapters.has(providerCode)) return;
    try {
      await this.providerRepo.increment(
        { code: providerCode },
        outcome === 'SUCCESS' ? 'successCount' : outcome === 'FAILURE' ? 'failureCount' : 'timeoutCount',
        1,
      );
    } catch (error) {
      this.logger.warn(`Failed to record provider outcome for ${providerCode}: ${error}`);
    }
  }

  /** Convenience wrapper: classify an adapter result into a stat bucket. */
  outcomeFromResult(result: ProviderTransactionResult): 'SUCCESS' | 'FAILURE' | 'TIMEOUT' | 'UNKNOWN' {
    if (result.success) return 'SUCCESS';
    if (result.unknown) return 'TIMEOUT';
    return 'FAILURE';
  }

  // ─── Provider selection analytics ──────────────────────────────────────

  /**
   * Record that a serving provider was selected for a given service.
   * Updates the in-memory cache and persists to the settings store.
   */
  recordProviderSelection(serviceType: ServiceType, providerCode: string): void {
    // Find or create the stats entry for this provider
    const existing = this.selectionStats.find((s) => s.providerCode === providerCode);
    if (existing) {
      existing.selectionCount++;
      // Add service if not already tracked
      if (!existing.servicesSelected.includes(serviceType)) {
        existing.servicesSelected.push(serviceType);
      }
      existing.lastSelectedAt = new Date().toISOString();
    } else {
      this.selectionStats.push({
        providerCode,
        selectionCount: 1,
        lastSelectedAt: new Date().toISOString(),
        servicesSelected: [serviceType],
      });
    }
    // Keep only the top 20 providers by selection count to avoid unbounded growth
    this.selectionStats.sort((a, b) => b.selectionCount - a.selectionCount);
    if (this.selectionStats.length > 20) {
      this.selectionStats = this.selectionStats.slice(0, 20);
    }
    this.saveSelectionStats();
  }

  /**
   * Get the current provider selection statistics, sorted by selection count descending.
   */
  getProviderSelectionStats(): ProviderSelectionStats[] {
    return [...this.selectionStats].sort((a, b) => b.selectionCount - a.selectionCount);
  }

  /**
   * Reset all selection analytics (admin only).
   */
  resetProviderSelectionStats(): void {
    this.selectionStats = [];
    this.saveSelectionStats();
  }
}