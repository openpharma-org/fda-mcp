/**
 * FDA information lookup tool implementation
 */

import { BaseTool, CancellationToken } from './base.js';
import { FdaRequestParams } from '../types/fda.js';
import { McpFdaRequestParamsSchema } from '../types/mcp-schemas.js';
import { ToolExecutionResult } from '../types/index.js';
import { FdaApiClient, getProvidedFaersFilters } from '../api/client.js';
import { cacheService } from '../utils/cache.js';
import { toolRateLimiter } from '../utils/rate-limiter.js';
import { logger } from '../logging/index.js';
import { errorHandler } from '../errors/index.js';
import { getOrangePurpleBookService } from '../services/orange-purple-book/index.js';

export class FdaInfoTool extends BaseTool<FdaRequestParams> {
  private apiClient: FdaApiClient;

  constructor() {
    super(
      'fda_info',
      'Unified tool for FDA drug and medical device information lookup. Access drug labels, adverse events, regulatory information, recalls, shortages, device registration data, Orange Book (patents/exclusivity), and Purple Book (biosimilars) from the FDA.',
      McpFdaRequestParamsSchema
    );

    this.apiClient = new FdaApiClient();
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
      const cachedResult = cacheService.get(cacheKey, requestId);
      if (cachedResult) {
        this.reportProgress(requestId, {
          requestId,
          stage: 'cache_hit',
          progress: 90,
          message: 'Found cached result',
          timestamp: new Date().toISOString()
        });

        return {
          success: true,
          data: cachedResult as any,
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

      // Execute FDA API search
      this.reportProgress(requestId, {
        requestId,
        stage: 'api_call',
        progress: 60,
        message: 'Calling FDA API',
        timestamp: new Date().toISOString()
      });

      const apiResponse = await this.apiClient.search(normalizedParams, requestId);

      // Check for cancellation after API call
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled after API call: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // Process and enhance the response
      this.reportProgress(requestId, {
        requestId,
        stage: 'processing',
        progress: 80,
        message: 'Processing API response',
        timestamp: new Date().toISOString()
      });

      const processedData = this.processApiResponse(apiResponse as any, normalizedParams);

      // Cache the result
      this.reportProgress(requestId, {
        requestId,
        stage: 'caching',
        progress: 90,
        message: 'Caching processed results',
        timestamp: new Date().toISOString()
      });

      cacheService.set(cacheKey, processedData, undefined, requestId);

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
    const entries = Object.entries(params as unknown as Record<string, unknown>)
      .filter(([, value]) => value !== undefined && value !== '')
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

  private processApiResponse(apiResponse: Record<string, unknown>, params: FdaRequestParams): Record<string, unknown> {
    const isCountQuery = Boolean(params.count);
    const results = Array.isArray(apiResponse.results) ? apiResponse.results : [];
    const meta = (apiResponse.metadata as { total?: number; skip?: number; limit?: number } | undefined) || {};
    const total = typeof meta.total === 'number' ? meta.total : results.length;
    const skip = typeof meta.skip === 'number' ? meta.skip : (params.skip || 0);

    const processed: Record<string, unknown> = {
      ...apiResponse,
      search_parameters: {
        method: params.method,
        search_term: params.search_term,
        search_type: params.search_type || 'general',
        limit: params.limit || 10,
        ...(params.skip ? { skip: params.skip } : {}),
        ...(params.count ? { count: params.count } : {})
      },
      summary: this.generateSummary(apiResponse, params)
    };

    if (isCountQuery) {
      processed.enhanced_metadata = {
        result_type: 'count_aggregation',
        bucket_count: results.length,
        count_field: params.count
      };
    } else {
      processed.enhanced_metadata = {
        result_count: results.length,
        total_matching: total,
        has_more_results: skip + results.length < total,
        search_categories: this.categorizeResults(results as Record<string, unknown>[], params.method),
        data_quality_score: this.calculateDataQuality(results as Record<string, unknown>[])
      };
    }

    return processed;
  }

  private generateSummary(apiResponse: Record<string, unknown>, params: FdaRequestParams): string {
    const resultCount = (apiResponse.results as any)?.length || 0;
    const totalResults = (apiResponse.metadata as any)?.total ?? resultCount;
    const searchType = params.search_type || 'general';
    const entity = params.method === 'lookup_drug' ? 'drugs' : 'devices';

    if (params.count) {
      if (resultCount === 0) {
        return `No count buckets found for "${params.search_term}" grouped by ${params.count} in ${searchType} search.`;
      }
      return `Returned ${resultCount} count buckets grouped by ${params.count} for "${params.search_term}" in ${searchType} search.`;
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