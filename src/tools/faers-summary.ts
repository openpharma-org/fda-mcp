/**
 * Reproducible FAERS cohort summary & disproportionality analysis (`summarise_adverse_events`)
 * Computes exact report counts, serious outcome breakdowns, top MedDRA PTs,
 * optional comparator cohort, and 2x2 ROR / PRR with 95% confidence intervals.
 */

import { z } from 'zod';
import { BaseTool, CancellationToken } from './base.js';
import { ToolExecutionResult } from '../types/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';
import { FdaDateRangeSchema } from '../types/mcp-schemas.js';
import { errorHandler } from '../errors/index.js';

export const SummariseAdverseEventsParamsSchema = z.object({
  drug_name: z
    .string()
    .trim()
    .min(1, 'drug_name is required')
    .max(200)
    .describe('Primary drug name (brand or generic) to analyze in FAERS (all reported roles: suspect, concomitant, or interacting)'),
  reaction: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional MedDRA Preferred Term (e.g. "Cardiotoxicity", "Neutropenia") for 2x2 disproportionality analysis (ROR & PRR with 95% CI)'),
  comparator_drug: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional comparator drug (e.g. "epirubicin") to analyze side by side under identical filters'),
  serious_only: z
    .boolean()
    .optional()
    .default(false)
    .describe('Restrict cohort and background to serious reports (serious:1). Default false.'),
  receivedate: FdaDateRangeSchema.describe('Optional reporting window in OpenFDA format [YYYYMMDD TO YYYYMMDD]'),
  top_reactions_limit: z
    .number()
    .int()
    .min(1)
    .max(30)
    .optional()
    .default(15)
    .describe('Number of top MedDRA Preferred Terms to return (1-30, default 15)')
});

export type SummariseAdverseEventsParams = z.infer<typeof SummariseAdverseEventsParamsSchema>;

export interface DisproportionalityResult {
  contingency_2x2: {
    a_drug_and_reaction: number;
    b_drug_other_reactions: number;
    c_other_drugs_and_reaction: number;
    d_other_drugs_other_reactions: number;
    total_background_reports: number;
  };
  ror: number | null;
  ror_ci95: [number, number] | null;
  prr: number | null;
  prr_ci95: [number, number] | null;
  signal_flag: boolean;
  inconsistent_counts?: boolean;
  note?: string;
}

function round3(val: number): number {
  return Math.round(val * 1000) / 1000;
}

/**
 * Pure 2x2 disproportionality calculator (ROR and PRR with Woolf 95% CIs).
 * Standard threshold: a >= 3 and lower 95% CI of ROR > 1.0.
 */
export function computeDisproportionality(
  a: number,
  b: number,
  c: number,
  d: number
): DisproportionalityResult {
  const total = a + b + c + d;
  const table = {
    a_drug_and_reaction: a,
    b_drug_other_reactions: b,
    c_other_drugs_and_reaction: c,
    d_other_drugs_other_reactions: d,
    total_background_reports: total
  };

  if (a < 0 || b < 0 || c < 0 || d < 0) {
    return {
      contingency_2x2: table,
      ror: null,
      ror_ci95: null,
      prr: null,
      prr_ci95: null,
      signal_flag: false,
      inconsistent_counts: true,
      note: 'Inconsistent FAERS counts produced a negative 2x2 cell; disproportionality cannot be computed reliably.'
    };
  }

  if (a === 0 || b === 0 || c === 0 || d === 0) {
    return {
      contingency_2x2: table,
      ror: null,
      ror_ci95: null,
      prr: null,
      prr_ci95: null,
      signal_flag: false,
      note: 'One or more 2x2 cells is zero; ROR/PRR undefined without continuity correction.'
    };
  }

  const ror = (a * d) / (b * c);
  const seLnRor = Math.sqrt(1 / a + 1 / b + 1 / c + 1 / d);
  const rorLow = Math.exp(Math.log(ror) - 1.96 * seLnRor);
  const rorHigh = Math.exp(Math.log(ror) + 1.96 * seLnRor);

  const prr = (a / (a + b)) / (c / (c + d));
  const seLnPrr = Math.sqrt(1 / a - 1 / (a + b) + 1 / c - 1 / (c + d));
  const prrLow = Math.exp(Math.log(prr) - 1.96 * seLnPrr);
  const prrHigh = Math.exp(Math.log(prr) + 1.96 * seLnPrr);

  return {
    contingency_2x2: table,
    ror: round3(ror),
    ror_ci95: [round3(rorLow), round3(rorHigh)],
    prr: round3(prr),
    prr_ci95: [round3(prrLow), round3(prrHigh)],
    signal_flag: a >= 3 && rorLow > 1.0
  };
}

function escapePhrase(value: string): string {
  return value.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildDrugClause(drugName: string): string {
  const esc = escapePhrase(drugName);
  return `(patient.drug.medicinalproduct:"${esc}" OR patient.drug.openfda.brand_name:"${esc}" OR patient.drug.openfda.generic_name:"${esc}")`;
}

export class SummariseAdverseEventsTool extends BaseTool<SummariseAdverseEventsParams> {
  private apiClient: FdaApiClient;

  constructor(apiClient?: FdaApiClient) {
    super(
      'summarise_adverse_events',
      'Generate a reproducible FAERS safety cohort summary for a drug (total reports across all drug roles, serious/death/hospitalization counts, top MedDRA reactions), optional comparator drug, and 2x2 disproportionality analysis (ROR & PRR with 95% CIs) for a target reaction.',
      SummariseAdverseEventsParamsSchema
    );
    this.apiClient = apiClient ?? getSharedFdaClient();
  }

  private async countMatchingReports(
    searchExpr: string | null,
    requestId: string,
    signal?: AbortSignal
  ): Promise<number> {
    const qp = new URLSearchParams([['limit', '1']]);
    if (searchExpr) {
      qp.set('search', searchExpr);
    }
    const data = await this.apiClient.rawQuery('/drug/event.json', qp, requestId, { signal });
    if (data._notFound) return 0;
    const total = (data.meta?.results as { total?: number } | undefined)?.total;
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) {
      throw new Error(`OpenFDA response missing valid meta.results.total for query: ${searchExpr ?? 'all_faers'}`);
    }
    return total;
  }

  private async fetchTopReactions(
    searchExpr: string,
    limit: number,
    requestId: string,
    signal?: AbortSignal
  ): Promise<Array<{ reaction: string; report_count: number }>> {
    const qp = new URLSearchParams([
      ['search', searchExpr],
      ['count', 'patient.reaction.reactionmeddrapt.exact'],
      ['limit', String(limit)]
    ]);
    const data = await this.apiClient.rawQuery('/drug/event.json', qp, requestId, { signal });
    if (data._notFound || !Array.isArray(data.results)) return [];
    return (data.results as Array<{ term: string; count: number }>).map((r) => ({
      reaction: r.term,
      report_count: r.count
    }));
  }

  private async buildDrugCohort(
    drugName: string,
    scopeClauses: string[],
    topReactionsLimit: number,
    reaction: string | undefined,
    backgroundTotal: number | null,
    backgroundReactionTotal: number | null,
    requestId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const clauses = [buildDrugClause(drugName), ...scopeClauses];
    const cohortExpr = clauses.join(' AND ');
    const reactionClause = reaction
      ? `patient.reaction.reactionmeddrapt.exact:"${escapePhrase(reaction.toUpperCase())}"`
      : null;

    const [totalReports, seriousReports, deathReports, hospReports, topReactions, drugReactionCount] =
      await Promise.all([
        this.countMatchingReports(cohortExpr, `${requestId}-total`, signal),
        this.countMatchingReports(`${cohortExpr} AND serious:1`, `${requestId}-serious`, signal),
        this.countMatchingReports(`${cohortExpr} AND seriousnessdeath:1`, `${requestId}-death`, signal),
        this.countMatchingReports(`${cohortExpr} AND seriousnesshospitalization:1`, `${requestId}-hosp`, signal),
        this.fetchTopReactions(cohortExpr, topReactionsLimit, `${requestId}-top`, signal),
        reactionClause
          ? this.countMatchingReports(`${cohortExpr} AND ${reactionClause}`, `${requestId}-rxn`, signal)
          : Promise.resolve(null)
      ]);

    let disproportionality: DisproportionalityResult | null = null;
    if (
      reaction &&
      drugReactionCount !== null &&
      backgroundTotal !== null &&
      backgroundReactionTotal !== null
    ) {
      // Do NOT clamp negative cells — pass raw differences so inconsistent counts are explicitly flagged
      const a = drugReactionCount;
      const b = totalReports - a;
      const c = backgroundReactionTotal - a;
      const d = backgroundTotal - totalReports - c;
      disproportionality = computeDisproportionality(a, b, c, d);
    }

    return {
      drug_name: drugName,
      effective_query: cohortExpr,
      total_reports: totalReports,
      serious_reports: seriousReports,
      serious_percent: totalReports > 0 ? round3((seriousReports / totalReports) * 100) : 0,
      death_reports: deathReports,
      hospitalization_reports: hospReports,
      top_reactions: topReactions,
      ...(reaction ? { target_reaction: reaction, target_reaction_reports: drugReactionCount, disproportionality } : {})
    };
  }

  protected async execute(
    params: SummariseAdverseEventsParams,
    requestId: string,
    cancellationToken?: CancellationToken
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const signal = cancellationToken?.signal;

    try {
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      const scopeClauses: string[] = [];
      if (params.receivedate) {
        scopeClauses.push(`receivedate:${params.receivedate}`);
      }
      if (params.serious_only) {
        scopeClauses.push('serious:1');
      }
      const scopeExpr = scopeClauses.length > 0 ? scopeClauses.join(' AND ') : null;

      let backgroundTotal: number | null = null;
      let backgroundReactionTotal: number | null = null;
      if (params.reaction) {
        const rxnClause = `patient.reaction.reactionmeddrapt.exact:"${escapePhrase(params.reaction.toUpperCase())}"`;
        const rxnBgExpr = scopeExpr ? `${scopeExpr} AND ${rxnClause}` : rxnClause;
        [backgroundTotal, backgroundReactionTotal] = await Promise.all([
          this.countMatchingReports(scopeExpr, `${requestId}-bg-total`, signal),
          this.countMatchingReports(rxnBgExpr, `${requestId}-bg-rxn`, signal)
        ]);
      }

      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      const [primaryCohort, comparatorCohort] = await Promise.all([
        this.buildDrugCohort(
          params.drug_name,
          scopeClauses,
          params.top_reactions_limit ?? 15,
          params.reaction,
          backgroundTotal,
          backgroundReactionTotal,
          `${requestId}-primary`,
          signal
        ),
        params.comparator_drug
          ? this.buildDrugCohort(
              params.comparator_drug,
              scopeClauses,
              params.top_reactions_limit ?? 15,
              params.reaction,
              backgroundTotal,
              backgroundReactionTotal,
              `${requestId}-comp`,
              signal
            )
          : Promise.resolve(null)
      ]);

      return {
        success: true,
        data: {
          cohort: primaryCohort,
          ...(comparatorCohort ? { comparator: comparatorCohort } : {}),
          parameters: {
            drug_roles_included: 'all (suspect, concomitant, and interacting; OpenFDA search API does not support nested per-drug role joins)',
            serious_only: params.serious_only ?? false,
            receivedate: params.receivedate ?? 'all_available'
          },
          caveats: [
            'FAERS is a spontaneous reporting database combining mandatory manufacturer reports with voluntary reports from healthcare professionals and consumers; counts reflect reporting volume, not true clinical incidence or risk.',
            'Cohorts include all FAERS reports mentioning the drug in any role (suspect, concomitant, or interacting) because OpenFDA flattens patient.drug arrays and cannot restrict drugcharacterization to the same drug element.',
            'ROR and PRR measure disproportionality within FAERS against the FAERS background population and do not establish causality; stimulated reporting, notoriety bias, and duplicate reports can affect values.'
          ],
          provenance: {
            endpoint: '/drug/event.json',
            background_scope: scopeExpr ?? 'all_faers',
            retrieved_at: new Date().toISOString()
          }
        },
        metadata: { executionTime: Date.now() - startTime, requestId }
      };
    } catch (error) {
      const fdaError = errorHandler.handleUnexpectedError(error, 'SummariseAdverseEventsTool.execute', requestId);
      const wasCancelled = cancellationToken?.isCancelled || fdaError.code === 'OPERATION_CANCELLED';
      return {
        success: false,
        error: { error: fdaError.message, code: wasCancelled ? 'OPERATION_CANCELLED' : fdaError.code, success: false },
        metadata: { executionTime: Date.now() - startTime, requestId, cancelled: wasCancelled }
      };
    }
  }
}
