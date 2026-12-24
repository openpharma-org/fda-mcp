/**
 * Focused FDA drug label tools: `get_label_sections` and `compare_labels`
 * Retrieves selected prescribing-information sections with version/set_id provenance
 * instead of dumping 1.1M-char full labels.
 */

import { z } from 'zod';
import { BaseTool, CancellationToken } from './base.js';
import { ToolExecutionResult } from '../types/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';
import { errorHandler } from '../errors/index.js';

const DEFAULT_LABEL_SECTIONS = [
  'boxed_warning',
  'indications_and_usage',
  'dosage_and_administration',
  'adverse_reactions',
  'clinical_studies'
];

const DEFAULT_COMPARE_SECTIONS = [
  'boxed_warning',
  'indications_and_usage',
  'dosage_and_administration',
  'adverse_reactions'
];

function formatEffectiveDate(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  return trimmed;
}

function extractSectionText(raw: unknown, maxChars: number): { text: string; truncated: boolean; original_chars: number } | null {
  if (raw === undefined || raw === null) return null;
  const combined = Array.isArray(raw) ? raw.filter((x) => typeof x === 'string').join('\n\n') : String(raw);
  if (!combined.trim()) return null;
  const originalChars = combined.length;
  if (originalChars > maxChars) {
    return {
      text: `${combined.slice(0, maxChars)}… [truncated ${originalChars - maxChars} chars]`,
      truncated: true,
      original_chars: originalChars
    };
  }
  return {
    text: combined,
    truncated: false,
    original_chars: originalChars
  };
}

export const GetLabelSectionsParamsSchema = z.object({
  drug_name: z
    .string()
    .trim()
    .min(1, 'drug_name is required')
    .max(200)
    .describe('Brand name, generic name, or active ingredient to look up in OpenFDA drug labels'),
  sections: z
    .array(z.string().trim().min(1).max(100))
    .min(1)
    .max(25)
    .optional()
    .default(DEFAULT_LABEL_SECTIONS)
    .describe('OpenFDA label section keys to retrieve (e.g. boxed_warning, indications_and_usage, dosage_and_administration, adverse_reactions, clinical_studies, clinical_pharmacology)'),
  max_chars_per_section: z
    .number()
    .int()
    .min(200)
    .max(30000)
    .optional()
    .default(4000)
    .describe('Maximum characters returned per section before truncation (default 4000)'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .default(1)
    .describe('Number of matching labels to return (1-5, default 1)')
});

export type GetLabelSectionsParams = z.infer<typeof GetLabelSectionsParamsSchema>;

export class GetLabelSectionsTool extends BaseTool<GetLabelSectionsParams> {
  private apiClient: FdaApiClient;

  constructor(apiClient?: FdaApiClient) {
    super(
      'get_label_sections',
      'Retrieve specific sections of an FDA drug label (e.g. boxed_warning, indications_and_usage, dosage_and_administration, adverse_reactions, clinical_studies) with SPL set_id, version, and effective date provenance.',
      GetLabelSectionsParamsSchema
    );
    this.apiClient = apiClient ?? getSharedFdaClient();
  }

  protected async execute(
    params: GetLabelSectionsParams,
    requestId: string,
    cancellationToken?: CancellationToken
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    try {
      const response = await this.apiClient.search(
        {
          method: 'lookup_drug',
          search_type: 'label',
          search_term: params.drug_name.trim(),
          limit: params.limit
        },
        requestId,
        { signal: cancellationToken?.signal }
      );

      const sections = params.sections ?? DEFAULT_LABEL_SECTIONS;
      const maxChars = params.max_chars_per_section ?? 4000;

      const labels = (response.results as Array<Record<string, any>>).map((rec) => {
        const extracted: Record<string, unknown> = {};
        for (const key of sections) {
          const sec = extractSectionText(rec[key], maxChars);
          extracted[key] = sec;
        }
        return {
          id: rec.id ?? null,
          set_id: rec.set_id ?? null,
          version: rec.version ?? null,
          effective_date: formatEffectiveDate(rec.effective_time),
          brand_name: rec.openfda?.brand_name?.[0] ?? null,
          generic_name: rec.openfda?.generic_name?.[0] ?? null,
          manufacturer_name: rec.openfda?.manufacturer_name?.[0] ?? null,
          application_number: rec.openfda?.application_number?.[0] ?? null,
          has_boxed_warning: Boolean(rec.boxed_warning && rec.boxed_warning.length > 0),
          sections: extracted
        };
      });

      return {
        success: true,
        data: {
          drug_name: params.drug_name.trim(),
          total_matching_labels: response.total_results,
          returned_labels: labels.length,
          requested_sections: sections,
          labels,
          provenance: {
            endpoint: '/drug/label.json',
            effective_query: response.effective_query,
            retrieved_at: new Date().toISOString()
          }
        },
        metadata: { executionTime: Date.now() - startTime, requestId }
      };
    } catch (error) {
      const fdaError = errorHandler.handleUnexpectedError(error, 'GetLabelSectionsTool.execute', requestId);
      return {
        success: false,
        error: { error: fdaError.message, code: fdaError.code, success: false },
        metadata: { executionTime: Date.now() - startTime, requestId }
      };
    }
  }
}

export const CompareLabelsParamsSchema = z.object({
  drugs: z
    .array(z.string().trim().min(1, 'drug name cannot be blank').max(200))
    .min(2, 'Provide at least 2 drug names to compare')
    .max(5, 'Maximum 5 drugs per comparison')
    .describe('List of 2-5 drug names to compare side by side (e.g. ["Doxil", "Adriamycin"] or ["Keytruda", "Opdivo"])'),
  sections: z
    .array(z.string().trim().min(1).max(100))
    .min(1)
    .max(15)
    .optional()
    .default(DEFAULT_COMPARE_SECTIONS)
    .describe('Label section keys to compare across drugs'),
  max_chars_per_section: z
    .number()
    .int()
    .min(200)
    .max(10000)
    .optional()
    .default(2000)
    .describe('Maximum characters per drug per section (default 2000)')
});

export type CompareLabelsParams = z.infer<typeof CompareLabelsParamsSchema>;

export class CompareLabelsTool extends BaseTool<CompareLabelsParams> {
  private apiClient: FdaApiClient;

  constructor(apiClient?: FdaApiClient) {
    super(
      'compare_labels',
      'Compare FDA drug label sections side by side across 2-5 drugs (e.g. boxed warnings, indications, dosing, adverse reactions) with SPL set_id and effective date provenance.',
      CompareLabelsParamsSchema
    );
    this.apiClient = apiClient ?? getSharedFdaClient();
  }

  protected async execute(
    params: CompareLabelsParams,
    requestId: string,
    cancellationToken?: CancellationToken
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const sections = params.sections ?? DEFAULT_COMPARE_SECTIONS;
    const maxChars = params.max_chars_per_section ?? 2000;

    try {
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      const lookups = await Promise.allSettled(
        params.drugs.map((drug, idx) =>
          this.apiClient.search(
            {
              method: 'lookup_drug',
              search_type: 'label',
              search_term: drug.trim(),
              limit: 1
            },
            `${requestId}-cmp-${idx}`,
            { signal: cancellationToken?.signal }
          )
        )
      );

      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // If every drug lookup failed with a network/API error, fail the tool instead of returning success
      if (lookups.every((o) => o.status === 'rejected')) {
        const firstReason = lookups[0].status === 'rejected' ? lookups[0].reason : new Error('All label comparisons failed');
        throw firstReason instanceof Error ? firstReason : new Error(String(firstReason));
      }

      const drugProfiles: Array<Record<string, unknown>> = [];
      const bySection: Record<string, Record<string, unknown>> = {};
      for (const sec of sections) {
        bySection[sec] = {};
      }

      const queries: Record<string, string | null> = {};

      for (let i = 0; i < params.drugs.length; i++) {
        const drug = params.drugs[i].trim();
        const outcome = lookups[i];
        if (outcome.status === 'rejected') {
          queries[drug] = null;
          drugProfiles.push({
            query: drug,
            found: false,
            error: (outcome.reason as Error)?.message || String(outcome.reason)
          });
          for (const sec of sections) {
            bySection[sec][drug] = null;
          }
          continue;
        }

        const res = outcome.value;
        queries[drug] = res.effective_query || null;
        const rec = (res.results[0] as Record<string, any>) || null;
        if (!rec) {
          drugProfiles.push({ query: drug, found: false });
          for (const sec of sections) {
            bySection[sec][drug] = null;
          }
          continue;
        }

        drugProfiles.push({
          query: drug,
          found: true,
          set_id: rec.set_id ?? null,
          version: rec.version ?? null,
          effective_date: formatEffectiveDate(rec.effective_time),
          brand_name: rec.openfda?.brand_name?.[0] ?? null,
          generic_name: rec.openfda?.generic_name?.[0] ?? null,
          application_number: rec.openfda?.application_number?.[0] ?? null,
          has_boxed_warning: Boolean(rec.boxed_warning && rec.boxed_warning.length > 0)
        });

        for (const sec of sections) {
          bySection[sec][drug] = extractSectionText(rec[sec], maxChars);
        }
      }

      return {
        success: true,
        data: {
          drugs_requested: params.drugs,
          sections_compared: sections,
          drug_profiles: drugProfiles,
          comparison_by_section: bySection,
          provenance: {
            endpoint: '/drug/label.json',
            effective_queries: queries,
            retrieved_at: new Date().toISOString()
          }
        },
        metadata: { executionTime: Date.now() - startTime, requestId }
      };
    } catch (error) {
      const fdaError = errorHandler.handleUnexpectedError(error, 'CompareLabelsTool.execute', requestId);
      const wasCancelled = cancellationToken?.isCancelled || fdaError.code === 'OPERATION_CANCELLED';
      return {
        success: false,
        error: { error: fdaError.message, code: wasCancelled ? 'OPERATION_CANCELLED' : fdaError.code, success: false },
        metadata: { executionTime: Date.now() - startTime, requestId, cancelled: wasCancelled }
      };
    }
  }
}
