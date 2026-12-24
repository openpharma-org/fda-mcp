/**
 * FDA API client with retry logic and error handling
 */

import { FdaRequestParams, FdaResponse, FdaSearchType, FdaMethod, FdaDrugRecord } from '../types/fda.js';
import { FdaError, FdaErrorType } from '../types/index.js';
import { config } from '../config/index.js';
import { logger } from '../logging/index.js';
import { errorHandler } from '../errors/index.js';
import { FDA_API_ENDPOINTS } from '../config/defaults.js';
import { fieldValidator } from './field-definitions.js';

export interface ApiClientOptions {
  timeout?: number;
  retryAttempts?: number;
  retryDelay?: number;
  userAgent?: string;
  deduplicationEnabled?: boolean;
}

export interface RequestOptions {
  timeout?: number;
  signal?: AbortSignal;
}

type FaersFilterKind = 'range' | 'code' | 'quoted' | 'rangeOrQuoted';

interface FaersFilterSpec {
  field: string;
  kind: FaersFilterKind;
}

const FAERS_FILTER_MAP: Record<string, FaersFilterSpec> = {
  receivedate: { field: 'receivedate', kind: 'range' },
  transmissiondate: { field: 'transmissiondate', kind: 'range' },
  receiptdate: { field: 'receiptdate', kind: 'range' },
  patient_sex: { field: 'patient.patientsex', kind: 'code' },
  patient_age_group: { field: 'patient.patientagegroup', kind: 'code' },
  patient_onset_age: { field: 'patient.patientonsetage', kind: 'rangeOrQuoted' },
  patient_weight: { field: 'patient.patientweight', kind: 'rangeOrQuoted' },
  serious: { field: 'serious', kind: 'code' },
  seriousness_death: { field: 'seriousnessdeath', kind: 'code' },
  seriousness_hospitalization: { field: 'seriousnesshospitalization', kind: 'code' },
  seriousness_life_threatening: { field: 'seriousnesslifethreatening', kind: 'code' },
  seriousness_disabling: { field: 'seriousnessdisabling', kind: 'code' },
  seriousness_congenital_anomali: { field: 'seriousnesscongenitalanomali', kind: 'code' },
  seriousness_other: { field: 'seriousnessother', kind: 'code' },
  drug_medicinal_product: { field: 'patient.drug.medicinalproduct', kind: 'quoted' },
  drug_characterization: { field: 'patient.drug.drugcharacterization', kind: 'code' },
  drug_indication: { field: 'patient.drug.drugindication', kind: 'quoted' },
  drug_administration_route: { field: 'patient.drug.drugadministrationroute', kind: 'quoted' },
  drug_start_date: { field: 'patient.drug.drugstartdate', kind: 'range' },
  drug_end_date: { field: 'patient.drug.drugenddate', kind: 'range' },
  openfda_brand_name: { field: 'patient.drug.openfda.brand_name', kind: 'quoted' },
  openfda_generic_name: { field: 'patient.drug.openfda.generic_name', kind: 'quoted' },
  openfda_manufacturer_name: { field: 'patient.drug.openfda.manufacturer_name', kind: 'quoted' },
  openfda_pharm_class_epc: { field: 'patient.drug.openfda.pharm_class_epc', kind: 'quoted' },
  openfda_pharm_class_moa: { field: 'patient.drug.openfda.pharm_class_moa', kind: 'quoted' },
  openfda_pharm_class_pe: { field: 'patient.drug.openfda.pharm_class_pe', kind: 'quoted' },
  openfda_pharm_class_cs: { field: 'patient.drug.openfda.pharm_class_cs', kind: 'quoted' },
  reaction_meddra_pt: { field: 'patient.reaction.reactionmeddrapt', kind: 'quoted' },
  reaction_outcome: { field: 'patient.reaction.reactionoutcome', kind: 'code' },
  occur_country: { field: 'occurcountry', kind: 'quoted' },
  primary_source_country: { field: 'primarysourcecountry', kind: 'quoted' },
  safety_report_id: { field: 'safetyreportid', kind: 'quoted' },
  report_type: { field: 'reporttype', kind: 'code' },
  company_numb: { field: 'companynumb', kind: 'quoted' },
  fulfill_expedite_criteria: { field: 'fulfillexpeditecriteria', kind: 'code' }
};

export const FAERS_FILTER_KEYS = Object.keys(FAERS_FILTER_MAP);

export function getProvidedFaersFilters(params: FdaRequestParams): string[] {
  const record = params as unknown as Record<string, unknown>;
  return FAERS_FILTER_KEYS.filter((key) => {
    const val = record[key];
    return typeof val === 'string' && val.trim().length > 0;
  });
}

function escapeOpenFdaPhrase(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatFilterClause(spec: FaersFilterSpec, rawValue: string): string {
  const value = rawValue.trim();
  if (spec.kind === 'range' || spec.kind === 'code') {
    return `${spec.field}:${value}`;
  }
  if (spec.kind === 'rangeOrQuoted') {
    if (value.startsWith('[') || /^\d+(\.\d+)?$/.test(value)) {
      return `${spec.field}:${value}`;
    }
    return `${spec.field}:"${escapeOpenFdaPhrase(value)}"`;
  }
  // quoted
  if (value.includes('*') || value.includes('?')) {
    return `${spec.field}:${value}`;
  }
  return `${spec.field}:"${escapeOpenFdaPhrase(value)}"`;
}

function resolveDefaultSearchType(method: FdaMethod, searchType?: FdaSearchType): FdaSearchType {
  if (searchType) return searchType;
  return method === 'lookup_device' ? 'device_registration' : 'general';
}

function wrapClauseIfNeeded(clause: string): string {
  const trimmed = clause.trim();
  // Always enclose any expression containing OR when combining with AND so expressions like
  // "(occurcountry:US) OR (occurcountry:AU)" are grouped as "((occurcountry:US) OR (occurcountry:AU)) AND ..."
  if (/\s+OR\s+/i.test(trimmed)) {
    return `(${trimmed})`;
  }
  return trimmed;
}

interface InFlightRequest<T> {
  promise: Promise<T>;
  controller: AbortController;
  subscribers: number;
}

const DISPLAY_ONLY_PARAM_KEYS = new Set([
  'detail',
  'sections',
  'fields',
  'max_bytes'
]);

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Operation cancelled'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Operation cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitWithCallerSignal<T>(
  sharedPromise: Promise<T>,
  callerSignal?: AbortSignal,
  onCallerAbort?: () => void
): Promise<T> {
  if (!callerSignal) {
    return sharedPromise;
  }
  if (callerSignal.aborted) {
    onCallerAbort?.();
    return Promise.reject(
      errorHandler.createError(
        FdaErrorType.API_ERROR,
        'Request cancelled by caller',
        'OPERATION_CANCELLED'
      )
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      onCallerAbort?.();
      reject(
        errorHandler.createError(
          FdaErrorType.API_ERROR,
          'Request cancelled by caller',
          'OPERATION_CANCELLED'
        )
      );
    };
    callerSignal.addEventListener('abort', onAbort, { once: true });
    sharedPromise.then(
      (value) => {
        callerSignal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        callerSignal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export class FdaApiClient {
  private baseUrl: string;
  private timeout: number;
  private retryAttempts: number;
  private userAgent: string;
  private deduplicationEnabled: boolean;
  private ongoingRequests: Map<string, InFlightRequest<FdaResponse>>;
  private requestStats: {
    totalRequests: number;
    deduplicatedRequests: number;
  };

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = config.getApiBaseUrl();
    this.timeout = options.timeout ?? config.getRequestTimeout();
    this.retryAttempts = options.retryAttempts ?? config.getRetryAttempts();
    this.userAgent = options.userAgent || `fda-mcp-server/${config.getConfig().version}`;
    this.deduplicationEnabled = options.deduplicationEnabled ?? true;
    this.ongoingRequests = new Map();
    this.requestStats = {
      totalRequests: 0,
      deduplicatedRequests: 0
    };
  }

  private buildUrl(endpoint: string, params: URLSearchParams): string {
    const url = new URL(endpoint, this.baseUrl);

    // Append query parameters
    for (const [key, value] of params.entries()) {
      url.searchParams.append(key, value);
    }

    return url.toString();
  }

  private buildSearchQuery(params: FdaRequestParams): string {
    const search_term = (params.search_term || '').trim();
    const search_type = resolveDefaultSearchType(params.method, params.search_type);
    const { method } = params;

    if (!search_term) {
      return '';
    }

    // Check if this is a complex query (contains FDA query syntax)
    const isComplex = this.isComplexQuery(search_term);
    if (isComplex) {
      return search_term;
    }

    const escaped = escapeOpenFdaPhrase(search_term);

    // Handle field-specific searches
    const fieldParam = this.getFieldParameter(search_type, params);
    if (fieldParam) {
      const hasWildcards = search_term.includes('*') || search_term.includes('?');
      if (hasWildcards) {
        return `${fieldParam}:${search_term}`;
      } else {
        return `${fieldParam}:"${escaped}"`;
      }
    }

    // Handle different search types with proper field queries
    switch (search_type) {
      case 'label':
        return `(openfda.brand_name:"${escaped}" OR openfda.generic_name:"${escaped}" OR openfda.substance_name:"${escaped}")`;

      case 'adverse_events':
        return `(patient.drug.medicinalproduct:"${escaped}" OR patient.drug.openfda.brand_name:"${escaped}" OR patient.drug.openfda.generic_name:"${escaped}")`;

      case 'recalls':
        if (search_term.match(/^Class\s+(I{1,3}|[123])$/i)) {
          return `classification:"${escaped}"`;
        } else {
          return `product_description:"${escaped}"`;
        }

      case 'shortages':
        return `(openfda.generic_name:"${escaped}" OR openfda.brand_name:"${escaped}" OR proprietary_name:"${escaped}" OR generic_name:"${escaped}")`;

      case 'substance':
        return `(names.name:"${escaped}" OR codes.code:"${escaped}" OR approvalID:"${escaped}")`;

      case 'device_registration':
        return `(registration.name:"${escaped}" OR products.openfda.device_name:"${escaped}" OR proprietary_name:"${escaped}")`;

      case 'device_pma':
        return `(trade_name:"${escaped}" OR generic_name:"${escaped}" OR applicant:"${escaped}")`;

      case 'device_510k':
        return `(device_name:"${escaped}" OR applicant:"${escaped}" OR openfda.device_name:"${escaped}")`;

      case 'device_udi':
        return `(brand_name:"${escaped}" OR device_description:"${escaped}" OR company_name:"${escaped}")`;

      case 'device_recalls':
        return `(product_description:"${escaped}" OR recalling_firm:"${escaped}" OR openfda.device_name:"${escaped}")`;

      case 'device_adverse_events':
        return `(device.brand_name:"${escaped}" OR device.generic_name:"${escaped}" OR device.manufacturer_d_name:"${escaped}")`;

      case 'device_classification':
        return `(device_name:"${escaped}" OR medical_specialty_description:"${escaped}" OR product_code:"${escaped}")`;

      case 'general':
      default:
        // For general drug searches, search across all relevant fields
        if (method === 'lookup_drug') {
          const allFields = this.getAllDrugFields();
          const hasWildcards = search_term.includes('*') || search_term.includes('?');

          const fieldQueries = allFields.map(fieldName => {
            if (hasWildcards) {
              return `${fieldName}:${search_term}`;
            } else {
              return `${fieldName}:"${escaped}"`;
            }
          });

          return `(${fieldQueries.join(' OR ')})`;
        } else {
          return `(registration.name:"${escaped}" OR products.openfda.device_name:"${escaped}" OR proprietary_name:"${escaped}")`;
        }
    }
  }

  private isComplexQuery(searchTerm: string): boolean {
    return (
      searchTerm.includes(':') ||
      searchTerm.includes('+AND+') ||
      searchTerm.includes('+OR+') ||
      searchTerm.includes('[') ||
      searchTerm.includes('(') ||
      searchTerm.includes('_exists_:') ||
      searchTerm.includes('_missing_:')
    );
  }

  private getAllDrugFields(): string[] {
    // Fields from original working implementation
    return [
      'application_number',
      'sponsor_name',
      'openfda.application_number',
      'openfda.brand_name',
      'openfda.generic_name',
      'openfda.manufacturer_name',
      'openfda.nui',
      'openfda.package_ndc',
      'openfda.pharm_class_cs',
      'openfda.pharm_class_epc',
      'openfda.pharm_class_pe',
      'openfda.pharm_class_moa',
      'openfda.product_ndc',
      'openfda.product_type',
      'openfda.route',
      'openfda.rxcui',
      'openfda.spl_id',
      'openfda.spl_set_id',
      'openfda.substance_name',
      'openfda.unii',
      'openfda.upc',
      'openfda.dosage_form',
      'openfda.is_original_packager',
      'openfda.original_packager_product_ndc',
      'products.active_ingredients.name',
      'products.active_ingredients.strength',
      'products.brand_name',
      'products.dosage_form',
      'products.marketing_status',
      'products.product_number',
      'products.reference_drug',
      'products.reference_standard',
      'products.route',
      'products.te_code'
    ];
  }

  private getFieldParameter(searchType: FdaSearchType, params: FdaRequestParams): string | undefined {
    const fieldMap: Record<FdaSearchType, keyof FdaRequestParams> = {
      general: 'fields_for_general',
      label: 'fields_for_label',
      adverse_events: 'fields_for_adverse_events',
      recalls: 'fields_for_recalls',
      shortages: 'fields_for_shortages',
      substance: 'fields_for_substance',
      device_registration: 'fields_for_device_registration',
      device_pma: 'fields_for_device_pma',
      device_510k: 'fields_for_device_510k',
      device_udi: 'fields_for_device_udi',
      device_recalls: 'fields_for_device_recalls',
      device_adverse_events: 'fields_for_device_adverse_events',
      device_classification: 'fields_for_device_classification'
    };

    const fieldKey = fieldMap[searchType];
    const fieldValue = fieldKey ? params[fieldKey] as string : undefined;

    // Validate field if provided
    if (fieldValue && !this.validateField(fieldValue, searchType)) {
      throw errorHandler.createError(
        FdaErrorType.VALIDATION_ERROR,
        `Invalid field: ${fieldValue}. Please use one of the valid FDA ${searchType} fields.`,
        'FDA_INVALID_FIELD',
        {
          invalidField: fieldValue,
          searchType,
          validFields: fieldValidator.getValidFields(searchType).slice(0, 10) // Show first 10 as examples
        }
      );
    }

    return fieldValue;
  }

  /**
   * Validate if a field is valid for the given search type
   */
  private validateField(field: string, searchType: FdaSearchType): boolean {
    return fieldValidator.validateField(field, searchType);
  }

  /**
   * Get list of valid fields for a search type
   */
  public getValidFields(searchType: FdaSearchType): string[] {
    return fieldValidator.getValidFields(searchType);
  }


  private getEndpoint(method: FdaMethod, searchType: FdaSearchType): string {
    if (method === 'lookup_drug') {
      const drugType = searchType as keyof typeof FDA_API_ENDPOINTS.drug;
      return FDA_API_ENDPOINTS.drug[drugType] || FDA_API_ENDPOINTS.drug.general;
    } else {
      const deviceType = searchType.replace('device_', '') as keyof typeof FDA_API_ENDPOINTS.device;
      return FDA_API_ENDPOINTS.device[deviceType] || FDA_API_ENDPOINTS.device.registration;
    }
  }

  private buildQueryParams(params: FdaRequestParams): URLSearchParams {
    const queryParams = new URLSearchParams();
    const searchClauses: string[] = [];
    const effectiveSearchType = resolveDefaultSearchType(params.method, params.search_type);

    const searchQuery = this.buildSearchQuery(params);
    if (searchQuery) {
      searchClauses.push(searchQuery);
    }

    // Add pharmacological class filter for drugs
    if (params.pharm_class && params.method === 'lookup_drug') {
      const pharmField = effectiveSearchType === 'adverse_events'
        ? 'patient.drug.openfda.pharm_class_epc'
        : 'openfda.pharm_class_epc';
      searchClauses.push(`${pharmField}:"${escapeOpenFdaPhrase(params.pharm_class)}"`);
    }

    // Add field existence filter (combined into the single `search` parameter)
    if (params.field_exists) {
      searchClauses.push(`_exists_:${params.field_exists}`);
    }

    // Compile all FAERS adverse-event filters, rejecting them explicitly on non-adverse_events endpoints
    const providedFaersFilters: Array<[string, string]> = [];
    const paramRecord = params as unknown as Record<string, unknown>;
    for (const key of Object.keys(FAERS_FILTER_MAP)) {
      const val = paramRecord[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        providedFaersFilters.push([key, val]);
      }
    }

    if (providedFaersFilters.length > 0) {
      if (effectiveSearchType !== 'adverse_events') {
        const names = providedFaersFilters.map(([k]) => k).join(', ');
        throw errorHandler.createError(
          FdaErrorType.VALIDATION_ERROR,
          `Adverse event filter(s) [${names}] are only supported when search_type is "adverse_events" (got "${effectiveSearchType}").`,
          'FDA_UNSUPPORTED_FILTER',
          { unsupportedFilters: providedFaersFilters.map(([k]) => k), searchType: effectiveSearchType }
        );
      }
      for (const [key, val] of providedFaersFilters) {
        searchClauses.push(formatFilterClause(FAERS_FILTER_MAP[key], val));
      }
    }

    if (searchClauses.length > 0) {
      const combined = searchClauses.length > 1
        ? searchClauses.map(wrapClauseIfNeeded).join(' AND ')
        : searchClauses[0];
      queryParams.set('search', combined);
    }

    if (params.limit) {
      queryParams.set('limit', params.limit.toString());
    }

    if (typeof params.skip === 'number' && params.skip > 0) {
      queryParams.set('skip', String(params.skip));
    }

    if (params.count) {
      queryParams.set('count', params.count);
    }

    return queryParams;
  }

  /**
   * Fetch and parse JSON while keeping the timeout deadline active across BOTH
   * headers AND response-body transfer.
   */
  private async fetchAndParseJson(
    url: string,
    requestId: string,
    options: RequestOptions = {}
  ): Promise<{ results?: unknown[]; meta?: Record<string, unknown>; [key: string]: unknown }> {
    const controller = new AbortController();
    const timeoutMs = options.timeout ?? this.timeout;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      logger.warn(`Request timeout after ${timeoutMs}ms`, { url }, {
        component: 'FDA_API_CLIENT',
        requestId
      });
    }, timeoutMs);

    try {
      const headers: Record<string, string> = {
        'User-Agent': this.userAgent,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      };

      // Add API key if available (openFDA accepts HTTP Basic with the API key as username)
      const apiKey = process.env.FDA_API_KEY?.trim();
      if (apiKey) {
        if (this.baseUrl.includes('api.fda.gov')) {
          headers['Authorization'] = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
        } else {
          headers['Authorization'] = `Bearer ${apiKey}`;
        }
      }

      logger.apiCall(url, {}, requestId);
      logger.debug(`FDA API URL: ${url} (timeout: ${timeoutMs}ms)`, {}, { component: 'FDA_API_CLIENT', requestId });
      const startTime = Date.now();

      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;

      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal
      });

      const duration = Date.now() - startTime;
      logger.apiResponse(url, response.status, duration, requestId);

      // Parse body while timeoutId is still active so stalled body transfers respect the deadline
      return await this.processResponse(response, requestId);
    } catch (error) {
      if (timedOut) {
        throw errorHandler.createError(
          FdaErrorType.TIMEOUT_ERROR,
          `Request timeout after ${timeoutMs}ms`,
          'FDA_TIMEOUT',
          { url, timeoutMs },
          undefined,
          requestId
        );
      }
      if (options.signal?.aborted) {
        throw errorHandler.createError(
          FdaErrorType.API_ERROR,
          'Request cancelled by caller',
          'OPERATION_CANCELLED',
          { url },
          undefined,
          requestId
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async processResponse(response: Response, requestId: string): Promise<{ results?: unknown[]; meta?: Record<string, unknown>; [key: string]: unknown }> {
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      let parsedError: { error?: { code?: string; message?: string } } | null = null;
      try {
        parsedError = errorText ? JSON.parse(errorText) : null;
      } catch {
        parsedError = null;
      }

      // OpenFDA returns HTTP 404 with code "NOT_FOUND" when a valid search matches zero records
      if (response.status === 404 && (parsedError?.error?.code === 'NOT_FOUND' || /no matches found/i.test(errorText))) {
        return {
          results: [],
          meta: { results: { total: 0, skip: 0, limit: 0 } },
          _notFound: true
        };
      }

      const apiMessage = parsedError?.error?.message;
      const detailMessage = apiMessage ? `${response.status} ${response.statusText}: ${apiMessage}` : `${response.status} ${response.statusText}`;

      if (response.status === 429) {
        const retryAfterHeader = response.headers.get('retry-after');
        let retryAfterMs: number | undefined;
        if (retryAfterHeader) {
          const seconds = Number(retryAfterHeader);
          if (Number.isFinite(seconds) && seconds > 0) {
            retryAfterMs = seconds * 1000;
          } else {
            const parsedDate = Date.parse(retryAfterHeader);
            if (!Number.isNaN(parsedDate) && parsedDate > Date.now()) {
              retryAfterMs = parsedDate - Date.now();
            }
          }
        }
        throw errorHandler.createError(
          FdaErrorType.RATE_LIMIT_ERROR,
          `FDA API rate limit exceeded (${detailMessage})`,
          'FDA_429',
          {
            status: 429,
            statusText: response.statusText,
            retryAfterMs,
            body: errorText.substring(0, 500)
          },
          undefined,
          requestId
        );
      }

      const errorType = response.status >= 500 ? FdaErrorType.API_ERROR : FdaErrorType.VALIDATION_ERROR;
      throw errorHandler.createError(
        errorType,
        `FDA API error: ${detailMessage}`,
        `FDA_${response.status}`,
        {
          status: response.status,
          statusText: response.statusText,
          openFdaCode: parsedError?.error?.code,
          body: errorText.substring(0, 500)
        },
        undefined,
        requestId
      );
    }

    try {
      const data = await response.json();
      logger.debug('FDA API response parsed', {
        resultCount: Array.isArray(data?.results) ? data.results.length : 0,
        total: data?.meta?.results?.total ?? null
      }, { component: 'FDA_API_CLIENT', requestId });
      return data;
    } catch (error) {
      throw errorHandler.createError(
        FdaErrorType.API_ERROR,
        'Invalid JSON response from FDA API',
        'FDA_INVALID_RESPONSE',
        { originalError: (error as Error).message },
        error as Error,
        requestId
      );
    }
  }

  private async executeWithRetry<T>(
    operation: () => Promise<T>,
    requestId: string,
    context: string,
    signal?: AbortSignal
  ): Promise<T> {
    let lastError: FdaError | undefined;

    for (let attempt = 0; attempt <= this.retryAttempts; attempt++) {
      if (signal?.aborted) {
        throw errorHandler.createError(
          FdaErrorType.API_ERROR,
          'Request cancelled by caller',
          'OPERATION_CANCELLED',
          undefined,
          undefined,
          requestId
        );
      }

      try {
        return await operation();
      } catch (error) {
        lastError = errorHandler.handleApiError(error, context, requestId);

        if (
          signal?.aborted ||
          lastError.code === 'OPERATION_CANCELLED' ||
          attempt === this.retryAttempts ||
          !errorHandler.isRetryableError(lastError)
        ) {
          break;
        }

        const delay = errorHandler.getRetryDelay(lastError, attempt);
        logger.warn(`Retry attempt ${attempt + 1}/${this.retryAttempts} after ${delay}ms`, {
          error: lastError.message,
          delay
        }, {
          component: 'FDA_API_CLIENT',
          requestId,
          operation: context
        });

        try {
          await sleepWithAbort(delay, signal);
        } catch {
          throw errorHandler.createError(
            FdaErrorType.API_ERROR,
            'Request cancelled by caller',
            'OPERATION_CANCELLED',
            undefined,
            undefined,
            requestId
          );
        }
      }
    }

    throw lastError;
  }

  /**
   * Generate a canonical upstream request key for deduplication (excludes display-only params)
   */
  private generateRequestKey(params: FdaRequestParams): string {
    const entries = Object.entries(params as unknown as Record<string, unknown>)
      .filter(([key, value]) => !DISPLAY_ONLY_PARAM_KEYS.has(key) && value !== undefined && value !== '')
      .sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(Object.fromEntries(entries));
  }

  /**
   * Get request deduplication statistics
   */
  public getRequestStats(): { totalRequests: number; deduplicatedRequests: number; deduplicationRate: number } {
    const deduplicationRate = this.requestStats.totalRequests > 0
      ? (this.requestStats.deduplicatedRequests / this.requestStats.totalRequests) * 100
      : 0;

    return {
      ...this.requestStats,
      deduplicationRate: Math.round(deduplicationRate * 100) / 100
    };
  }

  /**
   * Execute a direct OpenFDA JSON query through the shared transport (auth, timeout, retry, 404/429 handling).
   */
  public async rawQuery(
    endpoint: string,
    queryParams: URLSearchParams,
    requestId: string,
    options: RequestOptions = {}
  ): Promise<{ results?: unknown[]; meta?: Record<string, unknown>; [key: string]: unknown }> {
    const url = this.buildUrl(endpoint, queryParams);
    return this.executeWithRetry(
      () => this.fetchAndParseJson(url, requestId, options),
      requestId,
      'rawQuery',
      options.signal
    );
  }

  public async search(params: FdaRequestParams, requestId: string, options: RequestOptions = {}): Promise<FdaResponse> {
    this.requestStats.totalRequests++;

    const executeSearch = async (signal?: AbortSignal): Promise<FdaResponse> => {
      const effectiveSearchType = resolveDefaultSearchType(params.method, params.search_type);
      const endpoint = this.getEndpoint(params.method, effectiveSearchType);
      const queryParams = this.buildQueryParams(params);
      const url = this.buildUrl(endpoint, queryParams);

      const data = await this.fetchAndParseJson(url, requestId, {
        timeout: options.timeout,
        signal
      });

      return this.transformResponse(data, params, queryParams.get('search') || '', effectiveSearchType, requestId);
    };

    // Skip deduplication if disabled
    if (!this.deduplicationEnabled) {
      return this.executeWithRetry(() => executeSearch(options.signal), requestId, 'search', options.signal);
    }

    const requestKey = this.generateRequestKey(params);
    const existing = this.ongoingRequests.get(requestKey);

    if (existing && !existing.controller.signal.aborted && existing.subscribers > 0) {
      this.requestStats.deduplicatedRequests++;
      existing.subscribers++;

      logger.debug('Request deduplication: using existing request', {
        requestKey: requestKey.substring(0, 50) + '...',
        subscribers: existing.subscribers,
        deduplicationRate: this.getRequestStats().deduplicationRate
      }, {
        component: 'FDA_API_CLIENT',
        requestId
      });

      let released = false;
      const releaseSubscriber = () => {
        if (released) return;
        released = true;
        existing.subscribers = Math.max(0, existing.subscribers - 1);
        if (existing.subscribers === 0) {
          if (this.ongoingRequests.get(requestKey) === existing) {
            this.ongoingRequests.delete(requestKey);
          }
          existing.controller.abort();
        }
      };

      try {
        return await waitWithCallerSignal(existing.promise, options.signal, releaseSubscriber);
      } finally {
        releaseSubscriber();
      }
    }

    // Create new shared in-flight request backed by its own AbortController
    const sharedController = new AbortController();
    const requestPromise = this.executeWithRetry(
      () => executeSearch(sharedController.signal),
      requestId,
      'search',
      sharedController.signal
    );
    // Prevent unhandled rejection if all callers cancel before underlying promise settles
    requestPromise.catch(() => {});

    const entry: InFlightRequest<FdaResponse> = {
      promise: requestPromise,
      controller: sharedController,
      subscribers: 1
    };
    this.ongoingRequests.set(requestKey, entry);

    let released = false;
    const releaseSubscriber = () => {
      if (released) return;
      released = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0) {
        if (this.ongoingRequests.get(requestKey) === entry) {
          this.ongoingRequests.delete(requestKey);
        }
        entry.controller.abort();
      }
    };

    try {
      return await waitWithCallerSignal(requestPromise, options.signal, releaseSubscriber);
    } finally {
      releaseSubscriber();
      requestPromise.finally(() => {
        if (this.ongoingRequests.get(requestKey) === entry) {
          this.ongoingRequests.delete(requestKey);
        }
      }).catch(() => {});
    }
  }

  private transformResponse(
    data: { results?: unknown[]; meta?: Record<string, unknown>; [key: string]: unknown },
    params: FdaRequestParams,
    effectiveQuery: string,
    effectiveSearchType: FdaSearchType,
    requestId: string
  ): FdaResponse {
    const results = (data.results as FdaDrugRecord[]) || [];
    const metaResults = (data.meta?.results as { total?: number; skip?: number; limit?: number } | undefined) || {};
    const total = typeof metaResults.total === 'number' ? metaResults.total : results.length;
    const skip = typeof metaResults.skip === 'number' ? metaResults.skip : (params.skip || 0);
    const limit = typeof metaResults.limit === 'number' ? metaResults.limit : (params.limit || 10);

    logger.debug('Transformed FDA API response', {
      searchType: effectiveSearchType,
      resultCount: results.length,
      total
    }, { component: 'FDA_API_CLIENT', requestId });

    return {
      success: true,
      query: params.search_term || '',
      effective_query: effectiveQuery,
      search_type: effectiveSearchType,
      total_results: total,
      results,
      metadata: {
        total,
        skip,
        limit
      }
    };
  }

  public async healthCheck(requestId: string): Promise<boolean> {
    try {
      await this.rawQuery(
        '/drug/drugsfda.json',
        new URLSearchParams([
          ['search', 'sponsor_name:pfizer'],
          ['limit', '1']
        ]),
        requestId,
        { timeout: 5000 }
      );
      return true;
    } catch (error) {
      logger.error('FDA API health check failed', error as Error, {
        component: 'FDA_API_CLIENT',
        requestId,
        operation: 'healthCheck'
      });
      return false;
    }
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public setTimeout(timeout: number): void {
    this.timeout = timeout;
  }

  /**
   * Clear all ongoing requests (useful for cleanup/testing)
   */
  public clearOngoingRequests(): void {
    const clearedCount = this.ongoingRequests.size;
    this.ongoingRequests.clear();

    if (clearedCount > 0) {
      logger.warn(`Cleared ${clearedCount} ongoing requests from deduplication cache`, {}, {
        component: 'FDA_API_CLIENT'
      });
    }
  }

  /**
   * Get current status of ongoing requests
   */
  public getOngoingRequestsStatus(): {
    count: number;
    keys: string[];
  } {
    return {
      count: this.ongoingRequests.size,
      keys: Array.from(this.ongoingRequests.keys()).map(key =>
        key.length > 100 ? key.substring(0, 100) + '...' : key
      )
    };
  }

  public setRetryAttempts(attempts: number): void {
    this.retryAttempts = attempts;
  }
}

let sharedClientInstance: FdaApiClient | null = null;

/**
 * Shared singleton OpenFDA HTTP client for unified deduplication, auth, retries, and timeout handling
 */
export function getSharedFdaClient(): FdaApiClient {
  if (!sharedClientInstance) {
    sharedClientInstance = new FdaApiClient();
  }
  return sharedClientInstance;
}