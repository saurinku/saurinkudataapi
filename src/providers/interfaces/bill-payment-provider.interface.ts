import {
  AirtimePurchaseRequest,
  DataPurchaseRequest,
  CablePurchaseRequest,
  ElectricityPurchaseRequest,
  EducationPurchaseRequest,
  InsurancePurchaseRequest,
  CustomerVerificationRequest,
  ProviderTransactionResult,
  MeterType,
} from '@vtu/types';

export interface BillPaymentProvider {
  getName(): string;

  /** Provider wallet float (VTPass /balance). Null when unsupported. */
  getProviderBalance?(): Promise<{ balance: number; currency: string } | null>;

  /** Live service catalogue (VTPass /services?identifier=...). Optional — local DB fallback is allowed. */
  getServiceCatalog?(identifier?: string): Promise<
    Array<{
      serviceID: string;
      name: string;
      minimumAmount: number | null;
      maximumAmount: number | null;
      productType: string | null;
    }>
  >;

  purchaseAirtime(request: AirtimePurchaseRequest): Promise<ProviderTransactionResult>;

  getDataPlans(networkCode: string): Promise<unknown[]>;

  purchaseData(request: DataPurchaseRequest): Promise<ProviderTransactionResult>;

  getCableProviders(): Promise<unknown[]>;

  getCablePlans(providerCode: string): Promise<unknown[]>;

  verifyCableCustomer(request: CustomerVerificationRequest): Promise<unknown>;

  purchaseCable(request: CablePurchaseRequest): Promise<ProviderTransactionResult>;

  getElectricityProviders(): Promise<unknown[]>;

  verifyElectricityMeter(request: CustomerVerificationRequest & { meterType?: MeterType }): Promise<unknown>;

  purchaseElectricity(request: ElectricityPurchaseRequest): Promise<ProviderTransactionResult>;

  /** Networks the aggregator supports for airtime (MTN, Airtel, …). Optional. */
  getAirtimeNetworks?(): Promise<Array<{ code: string; name: string }>>;

  /** Networks the aggregator supports for data bundles (MTN, Airtel, …). Optional. */
  getDataNetworks?(): Promise<Array<{ code: string; name: string }>>;

  /**
   * Tariff/meter-type options (prepaid / postpaid) the aggregator exposes for a
   * disco. Optional — aggregators without a variation catalogue return [].
   */
  getElectricityTariffs?(providerCode: string): Promise<unknown[]>;

  /** Education products (WAEC result checker) — variation codes. */
  getEducationProducts?(): Promise<unknown[]>;

  /** Purchase education product (e.g. WAEC PIN) — returns PIN/serial in metadata. */
  purchaseEducation?(
    request: EducationPurchaseRequest,
  ): Promise<ProviderTransactionResult>;

  /** Third-party motor insurance options (ui-insure variations). */
  getInsuranceProducts?(): Promise<unknown[]>;

  /** Purchase third-party motor insurance — returns certificate URL in metadata. */
  purchaseInsurance?(
    request: InsurancePurchaseRequest,
  ): Promise<ProviderTransactionResult>;

  queryTransaction(providerReference: string): Promise<ProviderTransactionResult>;
}