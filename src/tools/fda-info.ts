/**
 * FDA information lookup tool implementation
 */

import { BaseTool, CancellationToken } from './base.js';
import { FdaRequestParams } from '../types/fda.js';
import { McpFdaRequestParamsSchema } from '../types/mcp-schemas.js';
import { ToolExecutionResult } from '../types/index.js';
import { FdaApiClient, getProvidedFaersFilters, getSharedFdaClient } from '../api/client.js';
import { cacheService } from '../utils/cache.js';
import { toolRateLimiter } from '../utils/rate-limiter.js';
import { logger } from '../logging/index.js';
import { errorHandler } from '../errors/index.js';
import { getOrangePurpleBookService } from '../services/orange-purple-book/index.js';
import { shapeAndCapResults } from '../utils/response-shaper.js';

const ENDPOINT_CACHE_TTL_MS: Record<string, number> = {
  general: 10 * 60 * 1000,
  label: 10 * 60 * 1000,
  substance: 10 * 60 * 1000,
  adverse_events: 5 * 60 * 1000,
  recalls: 2 * 60 * 1000,
  shortages: 2 * 60 * 1000
};

const DISPLAY_PARAM_KEYS = new Set(['detail', 'sections', 'fields', 'max_bytes']);

export class FdaInfoTool extends BaseTool<FdaRequestParams> {
  private apiClient: FdaApiClient;

  constructor(apiClient?: FdaApiClient) {
    super(
      'fda_info',
      'Unified tool for FDA drug and medical device information lookup. Access drug labels, adverse events, regulatory information, recalls, shortages, device registration data, Orange Book (patents/exclusivity), and Purple Book (biosimilars) from the FDA.',
      McpFdaRequestParamsSchema
    );

    this.apiClient = apiClient ?? getSharedFdaClient();
  }

  /**
   * Check if method is Orange/Purple Book related
   */
  private isOrangePurpleBookMethod(method: string): boolean {
    return [
      'search_orange_book',
      'get_therapeutic_equivalents',
      'get_patent_exclusivity',
      'analyze_patent_cliff',
      'search_purple_book',
      'get_biosimilar_interchangeability'
    ].includes(method);
  }

  /**
   * Execute Orange/Purple Book methods
   */
  private async executeOrangePurpleBookMethod(
    params: FdaRequestParams,
    requestId: string,
    startTime: number,
    cancellationToken?: CancellationToken
  ): Promise<ToolExecutionResult> {
    try {
      // Check for cancellation early
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // Validate method-specific required parameters before initializing DB
      const drugQuery = (params.drug_name || params.search_term || '').trim();
      const ndaQuery = (params.nda_number || params.search_term || '').trim();
      const refQuery = (params.reference_product || params.drug_name || params.search_term || '').trim();

      if (params.method === 'get_patent_exclusivity' && !ndaQuery) {
        throw new Error('nda_number is required for get_patent_exclusivity');
      }
      if (params.method === 'get_biosimilar_interchangeability' && !refQuery) {
        throw new Error('reference_product, drug_name, or search_term is required for get_biosimilar_interchangeability');
      }
      if (
        ['search_orange_book', 'get_therapeutic_equivalents', 'analyze_patent_cliff', 'search_purple_book'].includes(params.method) &&
        !drugQuery
      ) {
        throw new Error(`drug_name or search_term is required for ${params.method}`);
      }

      const service = getOrangePurpleBookService();

      // Ensure database is ready (will download on first use)
      this.reportProgress(requestId, {
        requestId,
        stage: 'initializing',
        progress: 20,
        message: 'Preparing Orange/Purple Book database...',
        timestamp: new Date().toISOString()
      });

      await service.ensureReady();

      // Check for cancellation after database initialization
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled after database init: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // Execute the appropriate method
      this.reportProgress(requestId, {
        requestId,
        stage: 'executing',
        progress: 60,
        message: `Executing ${params.method}...`,
        timestamp: new Date().toISOString()
      });

      let result: any;

      switch (params.method) {
        case 'search_orange_book':
          result = service.searchOrangeBook(
            drugQuery,
            params.include_generics ?? true
          );
          break;

        case 'get_therapeutic_equivalents':
          result = service.getTherapeuticEquivalents(drugQuery);
          break;

        case 'get_patent_exclusivity':
          result = service.getPatentExclusivity(ndaQuery);
          break;

        case 'analyze_patent_cliff':
          result = service.analyzePatentCliff(
            drugQuery,
            params.years_ahead ?? 5
          );
          break;

        case 'search_purple_book':
          result = service.searchPurpleBook(drugQuery);
          break;

        case 'get_biosimilar_interchangeability':
          result = service.getBiosimilarInterchangeability(refQuery);
          break;

        default:
          throw new Error(`Unknown Orange/Purple Book method: ${params.method}`);
      }

      // Report completion
      this.reportProgress(requestId, {
        requestId,
        stage: 'complete',
        progress: 100,
        message: 'Query completed successfully',
        timestamp: new Date().toISOString()
      });

      const executionTime = Date.now() - startTime;

      return {
        success: true,
        data: result,
        metadata: {
          executionTime,
          requestId,
          fromCache: false,
          tool: this.toolName,
          timestamp: new Date().toISOString(),
          mcpSpecVersion: '2025-06-18'
        }
      };

    } catch (error) {
      const fdaError = errorHandler.handleUnexpectedError(error, 'FdaInfoTool.executeOrangePurpleBookMethod', requestId);

      const wasCancelled = cancellationToken?.isCancelled ||
                          fdaError.message.includes('cancelled') ||
                          fdaError.message.includes('aborted');

      return {
        success: false,
        error: {
          error: fdaError.message,
          code: wasCancelled ? 'OPERATION_CANCELLED' : fdaError.code,
          success: false
        },
        metadata: {
          executionTime: Date.now() - startTime,
          requestId,
          cancelled: wasCancelled
        }
      };
    }
  }

  protected async execute(
    params: FdaRequestParams,
    requestId: string,
    cancellationToken?: CancellationToken
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();

    try {
      // Reject FAERS-only filters on Orange/Purple Book methods before dispatch or DB init
      const providedFaersFilters = getProvidedFaersFilters(params);
      if (this.isOrangePurpleBookMethod(params.method)) {
        if (providedFaersFilters.length > 0) {
          throw errorHandler.handleValidationError([
            `Adverse event filter(s) [${providedFaersFilters.join(', ')}] are not supported for ${params.method}`
          ], requestId);
        }
        return await this.executeOrangePurpleBookMethod(params, requestId, startTime, cancellationToken);
      }

      // Normalize default search_type by method (device lookups default to device_registration)
      const normalizedParams: FdaRequestParams = {
        ...params,
        search_type: params.search_type || (params.method === 'lookup_device' ? 'device_registration' : 'general')
      };

      // Check for cancellation early
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // Validate search parameters before checking cache or consuming rate limit
      this.reportProgress(requestId, {
        requestId,
        stage: 'validation',
        progress: 20,
        message: 'Validating search parameters',
        timestamp: new Date().toISOString()
      });

      this.validateSearchParams(normalizedParams);

      // Check cache BEFORE consuming upstream rate limit
      this.reportProgress(requestId, {
        requestId,
        stage: 'cache_check',
        progress: 35,
        message: 'Checking cache for existing results',
        timestamp: new Date().toISOString()
      });

      const cacheKey = this.buildCacheKey(normalizedParams);
      const cachedRawResponse = cacheService.get<Record<string, unknown>>(cacheKey, requestId);
      if (cachedRawResponse) {
        this.reportProgress(requestId, {
          requestId,
          stage: 'cache_hit',
          progress: 90,
          message: 'Found cached result',
          timestamp: new Date().toISOString()
        });

        const shapedFromCache = this.processApiResponse(cachedRawResponse, normalizedParams);

        return {
          success: true,
          data: shapedFromCache as any,
          metadata: {
            executionTime: Date.now() - startTime,
            requestId,
            fromCache: true
          }
        };
      }

      // Apply rate limiting only for uncached upstream requests
      this.reportProgress(requestId, {
        requestId,
        stage: 'rate_limiting',
        progress: 45,
        message: 'Checking rate limits',
        timestamp: new Date().toISOString()
      });

      const rateLimitInfo = toolRateLimiter.consume('fda_api', requestId);
      if (rateLimitInfo.isExceeded) {
        throw errorHandler.handleRateLimitError(
          rateLimitInfo.limit,
          60000, // 1 minute window
          requestId
        );
      }

      // Log tool execution
      logger.toolExecution(this.toolName, normalizedParams as any, requestId);

      // Check for cancellation before API call
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled before API call: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // Execute FDA API search with cancellation signal propagation
      this.reportProgress(requestId, {
        requestId,
        stage: 'api_call',
        progress: 60,
        message: 'Calling FDA API',
        timestamp: new Date().toISOString()
      });

      const apiResponse = await this.apiClient.search(normalizedParams, requestId, {
        signal: cancellationToken?.signal
      });

      // Check for cancellation after API call
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled after API call: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // Cache raw upstream API response so callers requesting different detail/sections/fields reuse it
      const ttl = ENDPOINT_CACHE_TTL_MS[normalizedParams.search_type || 'general'] ?? 5 * 60 * 1000;
      cacheService.set(cacheKey, apiResponse as unknown as Record<string, unknown>, ttl, requestId);

      // Process and shape the response for this caller's detail/sections/fields/max_bytes
      this.reportProgress(requestId, {
        requestId,
        stage: 'processing',
        progress: 85,
        message: 'Processing API response',
        timestamp: new Date().toISOString()
      });

      const processedData = this.processApiResponse(apiResponse as unknown as Record<string, unknown>, normalizedParams);

      const executionTime = Date.now() - startTime;

      return {
        success: true,
        data: processedData as any,
        metadata: {
          executionTime,
          requestId,
          fromCache: false
        }
      };

    } catch (error) {
      const fdaError = errorHandler.handleUnexpectedError(error, 'FdaInfoTool.execute', requestId);

      // Check if this was a cancellation
      const wasCancelled = cancellationToken?.isCancelled ||
                          fdaError.message.includes('cancelled') ||
                          fdaError.message.includes('aborted');

      return {
        success: false,
        error: {
          error: fdaError.message,
          code: wasCancelled ? 'OPERATION_CANCELLED' : fdaError.code,
          success: false
        },
        metadata: {
          executionTime: Date.now() - startTime,
          requestId,
          cancelled: wasCancelled
        }
      };
    }
  }

  private buildCacheKey(params: FdaRequestParams): string {
    // Exclude display-only shaping params so different detail/sections/fields views share one cached upstream response
    const entries = Object.entries(params as unknown as Record<string, unknown>)
      .filter(([key, value]) => !DISPLAY_PARAM_KEYS.has(key) && value !== undefined && value !== '')
      .sort(([a], [b]) => a.localeCompare(b));
    return `fda_tool:${JSON.stringify(Object.fromEntries(entries))}`;
  }

  private validateSearchParams(params: FdaRequestParams): void {
    const errors: string[] = [];
    const searchTerm = params.search_term || '';

    // Validate search term length
    if (searchTerm.length > 500) {
      errors.push('Search term must be 500 characters or less');
    }

    // Validate search term is not empty after trimming
    if (!searchTerm.trim()) {
      errors.push('Search term cannot be empty');
    }

    // Validate method and search_type compatibility
    if (params.method === 'lookup_drug') {
      const validDrugTypes = ['general', 'label', 'adverse_events', 'recalls', 'shortages', 'substance'];
      if (params.search_type && !validDrugTypes.includes(params.search_type)) {
        errors.push(`Invalid search_type for drug lookup: ${params.search_type}`);
      }
    } else if (params.method === 'lookup_device') {
      const validDeviceTypes = [
        'device_registration', 'device_pma', 'device_510k', 'device_udi',
        'device_recalls', 'device_adverse_events', 'device_classification'
      ];
      if (params.search_type && !validDeviceTypes.includes(params.search_type)) {
        errors.push(`Invalid search_type for device lookup: ${params.search_type}`);
      }
    }

    // Validate FAERS filter compatibility before rate limiting or API call
    const providedFaersFilters = getProvidedFaersFilters(params);
    if (providedFaersFilters.length > 0 && params.search_type !== 'adverse_events') {
      errors.push(
        `Adverse event filter(s) [${providedFaersFilters.join(', ')}] are only supported when search_type is "adverse_events" (got "${params.search_type || 'general'}")`
      );
    }

    // Validate limit bounds
    if (params.limit !== undefined && (params.limit < 1 || params.limit > 100)) {
      errors.push('Limit must be between 1 and 100');
    }

    if (errors.length > 0) {
      throw errorHandler.handleValidationError(errors);
    }
  }

  private measureMcpEnvelopeBytes(data: Record<string, unknown>): number {
    // Representative worst-case BaseTool.formatSuccessResponse wrapper overhead (full 36-char UUID + margin)
    const wrapped = {
      success: true,
      data,
      metadata: {
        executionTime: 99999999,
        requestId: '00000000-0000-0000-0000-000000000000',
        cancelled: false,
        tool: this.toolName,
        timestamp: '2026-12-24T00:00:00.000Z',
        mcpSpecVersion: '2025-06-18'
      }
    };
    return Buffer.byteLength(JSON.stringify(wrapped), 'utf8') + 16;
  }

  private processApiResponse(apiResponse: Record<string, unknown>, params: FdaRequestParams): Record<string, unknown> {
    const isCountQuery = Boolean(params.count);
    const searchType = params.search_type || (params.method === 'lookup_device' ? 'device_registration' : 'general');
    const rawResults = Array.isArray(apiResponse.results) ? apiResponse.results : [];
    const meta = (apiResponse.metadata as { total?: number; skip?: number; limit?: number } | undefined) || {};
    const total = typeof meta.total === 'number' ? meta.total : rawResults.length;
    const skip = typeof meta.skip === 'number' ? meta.skip : (params.skip || 0);

    const searchParameters = {
      method: params.method,
      search_term: params.search_term,
      search_type: searchType,
      limit: params.limit || 10,
      detail: params.detail ?? 'standard',
      ...(params.sections ? { sections: params.sections } : {}),
      ...(params.fields ? { fields: params.fields } : {}),
      ...(params.skip ? { skip: params.skip } : {}),
      ...(params.count ? { count: params.count } : {})
    };

    const buildProcessed = (
      results: Record<string, unknown>[],
      detail: string,
      truncatedByByteCap: boolean,
      oversizedFirstRecord: boolean,
      returnedBeforeCap: number,
      maxBytes: number,
      nextSkip?: number
    ): Record<string, unknown> => {
      const processed: Record<string, unknown> = {
        ...apiResponse,
        results,
        search_parameters: searchParameters,
        summary: this.generateSummary(
          { ...apiResponse, results },
          params,
          oversizedFirstRecord ? maxBytes : undefined
        )
      };

      if (isCountQuery) {
        processed.enhanced_metadata = {
          result_type: 'count_aggregation',
          bucket_count: results.length,
          count_field: params.count,
          truncated_by_byte_cap: truncatedByByteCap,
          ...(oversizedFirstRecord ? { oversized_first_record: true } : {}),
          ...(truncatedByByteCap
            ? {
                returned_before_cap: returnedBeforeCap,
                max_bytes: maxBytes
              }
            : {})
        };
      } else {
        processed.enhanced_metadata = {
          detail,
          result_count: results.length,
          total_matching: total,
          has_more_results: skip + results.length < total,
          truncated_by_byte_cap: truncatedByByteCap,
          ...(oversizedFirstRecord ? { oversized_first_record: true } : {}),
          ...(truncatedByByteCap
            ? {
                returned_before_cap: returnedBeforeCap,
                max_bytes: maxBytes,
                ...(nextSkip !== undefined ? { next_skip: nextSkip } : {}),
                truncation_hint: oversizedFirstRecord
                  ? 'First matching record exceeded max_bytes. Retry with detail:"summary", narrower sections/fields, or a higher max_bytes.'
                  : 'Use detail:"summary", sections:[...], fields:[...], or smaller limit/skip to retrieve remaining records.'
              }
            : {}),
          search_categories: this.categorizeResults(rawResults as Record<string, unknown>[], params.method),
          data_quality_score: this.calculateDataQuality(rawResults as Record<string, unknown>[])
        };
      }
      return processed;
    };

    // Measure actual empty-results envelope size first
    const maxBytes = params.max_bytes ?? (params.detail === 'full' ? 500_000 : 100_000);
    const emptyNormal = buildProcessed([], params.detail ?? 'standard', false, false, rawResults.length, maxBytes);
    const emptyNormalBytes = this.measureMcpEnvelopeBytes(emptyNormal);

    // If the verbose normal envelope itself fits within maxBytes, shape & cap normally, then verify exact serialized fit
    if (emptyNormalBytes <= maxBytes) {
      const shaped = shapeAndCapResults(rawResults, params, searchType, emptyNormalBytes);
      let kept = shaped.results;
      let truncated = shaped.truncatedByByteCap;
      let oversized = shaped.oversizedFirstRecord;
      let nextSkip = shaped.nextSkip;

      let candidate = buildProcessed(kept, shaped.detail, truncated, oversized, shaped.returnedBeforeCap, shaped.maxBytes, nextSkip);
      while (kept.length > 0 && this.measureMcpEnvelopeBytes(candidate) > maxBytes) {
        kept = kept.slice(0, -1);
        truncated = true;
        oversized = kept.length === 0 && shaped.returnedBeforeCap > 0;
        nextSkip = !isCountQuery && kept.length > 0 ? skip + kept.length : undefined;
        candidate = buildProcessed(kept, shaped.detail, truncated, oversized, shaped.returnedBeforeCap, shaped.maxBytes, nextSkip);
      }

      if (this.measureMcpEnvelopeBytes(candidate) <= maxBytes) {
        return candidate;
      }
    }

    // Compact fallback when max_bytes is very tight (e.g. 1024 bytes) so the final MCP text NEVER exceeds max_bytes
    const compactShell = (
      results: Record<string, unknown>[],
      truncated: boolean,
      oversized: boolean,
      nextSkip?: number
    ): Record<string, unknown> => ({
      success: true,
      query: params.search_term || '',
      search_type: searchType,
      total_results: total,
      results,
      summary: this.generateSummary({ ...apiResponse, results }, params, oversized ? maxBytes : undefined),
      enhanced_metadata: isCountQuery
        ? {
            result_type: 'count_aggregation',
            bucket_count: results.length,
            truncated_by_byte_cap: truncated,
            ...(oversized ? { oversized_first_record: true } : {})
          }
        : {
            result_count: results.length,
            total_matching: total,
            has_more_results: skip + results.length < total,
            truncated_by_byte_cap: truncated,
            ...(oversized ? { oversized_first_record: true } : {}),
            ...(nextSkip !== undefined ? { next_skip: nextSkip } : {})
          }
    });

    const compactEmptyBytes = this.measureMcpEnvelopeBytes(compactShell([], true, true));
    const shaped = shapeAndCapResults(rawResults, params, searchType, compactEmptyBytes);
    let kept = shaped.results;
    let truncated = shaped.truncatedByByteCap;
    let oversized = shaped.oversizedFirstRecord;
    let nextSkip = shaped.nextSkip;

    let candidate = compactShell(kept, truncated, oversized, nextSkip);
    while (kept.length > 0 && this.measureMcpEnvelopeBytes(candidate) > maxBytes) {
      kept = kept.slice(0, -1);
      truncated = true;
      oversized = kept.length === 0 && shaped.returnedBeforeCap > 0;
      nextSkip = !isCountQuery && kept.length > 0 ? skip + kept.length : undefined;
      candidate = compactShell(kept, truncated, oversized, nextSkip);
    }

    // Final fixed-size bounded fallback omitting variable-length query text (e.g. long multibyte search terms)
    if (this.measureMcpEnvelopeBytes(candidate) > maxBytes) {
      return {
        success: true,
        search_type: searchType,
        total_results: total,
        results: [],
        summary: isCountQuery
          ? `Matched ${total} count buckets; exceeded max_bytes (${maxBytes}). Increase max_bytes.`
          : `Matched ${total} records; exceeded max_bytes (${maxBytes}). Increase max_bytes or narrow fields.`,
        enhanced_metadata: isCountQuery
          ? {
              result_type: 'count_aggregation',
              bucket_count: 0,
              truncated_by_byte_cap: true,
              oversized_first_record: rawResults.length > 0
            }
          : {
              result_count: 0,
              total_matching: total,
              has_more_results: total > 0,
              truncated_by_byte_cap: true,
              oversized_first_record: rawResults.length > 0
            }
      };
    }

    return candidate;
  }

  private generateSummary(
    apiResponse: Record<string, unknown>,
    params: FdaRequestParams,
    oversizedMaxBytes?: number
  ): string {
    const resultCount = (apiResponse.results as any)?.length || 0;
    const totalResults = (apiResponse.metadata as any)?.total ?? resultCount;
    const searchType = params.search_type || 'general';
    const entity = params.method === 'lookup_drug' ? 'drugs' : 'devices';

    if (params.count) {
      if (oversizedMaxBytes !== undefined && resultCount === 0 && totalResults > 0) {
        return `Matched ${totalResults} count buckets grouped by ${params.count}, but the response exceeded max_bytes (${oversizedMaxBytes} bytes). Retry with a higher max_bytes or smaller limit.`;
      }
      if (resultCount === 0) {
        return `No count buckets found for "${params.search_term}" grouped by ${params.count} in ${searchType} search.`;
      }
      return `Returned ${resultCount} count buckets grouped by ${params.count} for "${params.search_term}" in ${searchType} search.`;
    }

    if (oversizedMaxBytes !== undefined && resultCount === 0 && totalResults > 0) {
      return `Found ${totalResults} ${entity} matching "${params.search_term}" in ${searchType} search, but the first record exceeded the max_bytes budget (${oversizedMaxBytes} bytes). Retry with detail:"summary", narrower sections/fields, or a higher max_bytes.`;
    }

    if (resultCount === 0) {
      return `No ${entity} found matching "${params.search_term}" in ${searchType} search.`;
    }

    if (resultCount === 1 && totalResults <= 1) {
      return `Found 1 ${entity.slice(0, -1)} matching "${params.search_term}" in ${searchType} search.`;
    }

    if (totalResults > resultCount) {
      return `Found ${resultCount} of ${totalResults} ${entity} matching "${params.search_term}" in ${searchType} search. Use limit or skip parameters to paginate.`;
    }

    return `Found ${resultCount} ${entity} matching "${params.search_term}" in ${searchType} search.`;
  }

  private categorizeResults(results: Record<string, unknown>[], method: string): Record<string, number> {
    const categories: Record<string, number> = {};

    if (method === 'lookup_drug') {
      results.forEach(result => {
        // Categorize by marketing status
        const status = (result as any).products?.[0]?.marketing_status || 'Unknown';
        categories[status] = (categories[status] || 0) + 1;
      });
    } else {
      results.forEach(result => {
        // Categorize by device class or type
        const deviceClass = (result as any).device_class || (result as any).medical_specialty_description || 'Unknown';
        categories[deviceClass] = (categories[deviceClass] || 0) + 1;
      });
    }

    return categories;
  }

  private calculateDataQuality(results: Record<string, unknown>[]): number {
    if (!results || results.length === 0) return 0;

    let totalScore = 0;
    results.forEach(result => {
      let score = 0;

      // Check for key fields presence
      if ((result as any).sponsor_name || (result as any).applicant) score += 20;
      if (result.products || result.device_name) score += 20;
      if (result.submissions || result.decision_date) score += 20;
      if (result.openfda) score += 20;
      if (result.application_number || result.k_number) score += 20;

      totalScore += score;
    });

    return Math.round(totalScore / results.length);
  }

  // Health check method
  public async healthCheck(requestId: string): Promise<boolean> {
    try {
      return await this.apiClient.healthCheck(requestId);
    } catch (error) {
      logger.error('FDA tool health check failed', error as Error, {
        component: 'FDA_TOOL',
        requestId,
        operation: 'healthCheck'
      });
      return false;
    }
  }

  // Method to get tool statistics
  public getStats(): {
    cacheStats: Record<string, unknown>;
    rateLimitStats: Record<string, unknown>;
    apiClientStats: Record<string, unknown>;
  } {
    return {
      cacheStats: cacheService.getStats() as any,
      rateLimitStats: toolRateLimiter.getStats() as any,
      apiClientStats: {
        ...this.apiClient.getRequestStats(),
        ongoingRequests: this.apiClient.getOngoingRequestsStatus()
      } as any
    };
  }

  // Method to clear caches
  public clearCache(requestId?: string): void {
    // Clear only FDA-related cache entries
    const keys = cacheService.getKeys();
    const fdaKeys = keys.filter(key => key.startsWith('fda_tool:'));

    fdaKeys.forEach(key => cacheService.delete(key, requestId));

    logger.info(`Cleared ${fdaKeys.length} FDA tool cache entries`, {
      clearedKeys: fdaKeys.length
    }, {
      component: 'FDA_TOOL',
      requestId
    });
  }
}