/**
 * Drug identity resolution & cross-MCP lookup hub (`resolve_drug`)
 * Ranks exact single-ingredient / exact brand matches above combination products,
 * preserves product-to-identifier relationships, flags ambiguity, and extracts BLA numbers cleanly.
 */

import { z } from 'zod';
import { BaseTool, CancellationToken } from './base.js';
import { ToolExecutionResult } from '../types/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';
import { getOrangePurpleBookService } from '../services/orange-purple-book/index.js';
import { errorHandler } from '../errors/index.js';

export const ResolveDrugParamsSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, 'query is required')
    .max(200, 'query must be 200 characters or fewer')
    .describe('Drug brand name, generic name, active ingredient, NDA/ANDA/BLA number, UNII, or RxCUI to resolve'),
  include_orange_purple_book: z
    .boolean()
    .optional()
    .default(true)
    .describe('Include local Orange Book / Purple Book NDA/BLA identifiers when the local database is available')
});

export type ResolveDrugParams = z.infer<typeof ResolveDrugParamsSchema>;

interface CandidateProduct {
  rank: number; // 0 = exact single-ingredient or exact brand/app match; 1 = exact brand/ingredient combo; 2 = partial
  source: 'drugsfda' | 'label';
  application_number: string | null;
  sponsor: string | null;
  brand_names: string[];
  generic_names: string[];
  active_ingredients: string[];
  dosage_forms: string[];
  routes: string[];
  pharm_class_epc: string[];
  pharm_class_moa: string[];
  unii: string[];
  rxcui: string[];
  spl_set_ids: string[];
  product_ndcs: string[];
}

function uniqueStrings(values?: unknown[]): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<string>();
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) {
      out.add(v.trim());
    }
  }
  return Array.from(out);
}

function scoreCandidate(cand: Omit<CandidateProduct, 'rank'>, normalizedQuery: string): number {
  const appNorm = (cand.application_number || '').toUpperCase().replace(/\s+/g, '');
  if (appNorm && (appNorm === normalizedQuery || appNorm.endsWith(normalizedQuery))) {
    return 0;
  }
  const exactBrand = cand.brand_names.some((b) => b.toUpperCase() === normalizedQuery);
  const exactIngredient = cand.active_ingredients.some((i) => i.toUpperCase() === normalizedQuery);
  const exactGeneric = cand.generic_names.some((g) => g.toUpperCase() === normalizedQuery);
  const isSingleIngredient = cand.active_ingredients.length <= 1;

  if (exactBrand && isSingleIngredient) return 0;
  if ((exactIngredient || exactGeneric) && isSingleIngredient) return 0;
  if (exactBrand || exactIngredient || exactGeneric) return 1;
  return 2;
}

export class ResolveDrugTool extends BaseTool<ResolveDrugParams> {
  private apiClient: FdaApiClient;

  constructor(apiClient?: FdaApiClient) {
    super(
      'resolve_drug',
      'Resolve a drug name or identifier into a canonical identity record (prioritizing exact single-ingredient/brand matches over combination products) with NDA/ANDA/BLA, UNII, RxCUI, SPL Set ID, NDC, and cross-MCP lookup hints for ChEMBL, Open Targets, ClinicalTrials.gov, and PubMed.',
      ResolveDrugParamsSchema
    );
    this.apiClient = apiClient ?? getSharedFdaClient();
  }

  protected async execute(
    params: ResolveDrugParams,
    requestId: string,
    cancellationToken?: CancellationToken
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const query = params.query;
    const normalizedQuery = query.toUpperCase().replace(/\s+/g, ' ');

    try {
      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      const [drugsFdaRes, labelRes] = await Promise.allSettled([
        this.apiClient.search(
          { method: 'lookup_drug', search_type: 'general', search_term: query, limit: 10 },
          `${requestId}-drugsfda`,
          { signal: cancellationToken?.signal }
        ),
        this.apiClient.search(
          { method: 'lookup_drug', search_type: 'label', search_term: query, limit: 5 },
          `${requestId}-label`,
          { signal: cancellationToken?.signal }
        )
      ]);

      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      const drugsFda = drugsFdaRes.status === 'fulfilled' ? drugsFdaRes.value : null;
      const labels = labelRes.status === 'fulfilled' ? labelRes.value : null;

      // If all requested upstream OpenFDA endpoints failed, return an error instead of false success
      if (!drugsFda && !labels) {
        const firstReason =
          (drugsFdaRes.status === 'rejected' && drugsFdaRes.reason) ||
          (labelRes.status === 'rejected' && labelRes.reason);
        throw firstReason instanceof Error ? firstReason : new Error('All OpenFDA drug resolution requests failed');
      }

      const candidates: CandidateProduct[] = [];

      for (const rec of (drugsFda?.results || []) as Array<Record<string, any>>) {
        const openfda = rec.openfda || {};
        const products = (Array.isArray(rec.products) ? rec.products : []) as Array<Record<string, any>>;
        const appNo = rec.application_number ? String(rec.application_number).trim() : null;
        const sponsor = rec.sponsor_name ? String(rec.sponsor_name).trim() : (uniqueStrings(openfda.manufacturer_name)[0] ?? null);

        if (products.length > 0) {
          // Rank each individual product separately so an application containing both A and A+B
          // does not conflate A+B into the single-ingredient canonical identity.
          for (const p of products) {
            const prodIngredients = uniqueStrings(
              Array.isArray(p.active_ingredients) ? p.active_ingredients.map((i: Record<string, any>) => i?.name) : []
            );
            const prodBrands = p.brand_name ? [String(p.brand_name).trim()] : uniqueStrings(openfda.brand_name);
            const baseCand: Omit<CandidateProduct, 'rank'> = {
              source: 'drugsfda',
              application_number: appNo,
              sponsor,
              brand_names: prodBrands,
              generic_names: uniqueStrings(openfda.generic_name),
              active_ingredients: prodIngredients.length > 0 ? prodIngredients : uniqueStrings(openfda.substance_name),
              dosage_forms: p.dosage_form ? [String(p.dosage_form).trim()] : [],
              routes: p.route ? [String(p.route).trim()] : uniqueStrings(openfda.route),
              pharm_class_epc: uniqueStrings(openfda.pharm_class_epc),
              pharm_class_moa: uniqueStrings(openfda.pharm_class_moa),
              unii: uniqueStrings(openfda.unii),
              rxcui: uniqueStrings(openfda.rxcui),
              spl_set_ids: uniqueStrings(openfda.spl_set_id),
              product_ndcs: uniqueStrings(openfda.product_ndc)
            };
            candidates.push({ ...baseCand, rank: scoreCandidate(baseCand, normalizedQuery) });
          }
        } else {
          const baseCand: Omit<CandidateProduct, 'rank'> = {
            source: 'drugsfda',
            application_number: appNo,
            sponsor,
            brand_names: uniqueStrings(openfda.brand_name),
            generic_names: uniqueStrings(openfda.generic_name),
            active_ingredients: uniqueStrings(openfda.substance_name),
            dosage_forms: [],
            routes: uniqueStrings(openfda.route),
            pharm_class_epc: uniqueStrings(openfda.pharm_class_epc),
            pharm_class_moa: uniqueStrings(openfda.pharm_class_moa),
            unii: uniqueStrings(openfda.unii),
            rxcui: uniqueStrings(openfda.rxcui),
            spl_set_ids: uniqueStrings(openfda.spl_set_id),
            product_ndcs: uniqueStrings(openfda.product_ndc)
          };
          candidates.push({ ...baseCand, rank: scoreCandidate(baseCand, normalizedQuery) });
        }
      }

      for (const rec of (labels?.results || []) as Array<Record<string, any>>) {
        const openfda = rec.openfda || {};
        const setIds = new Set<string>(uniqueStrings(openfda.spl_set_id));
        if (rec.set_id) setIds.add(String(rec.set_id).trim());
        const baseCand: Omit<CandidateProduct, 'rank'> = {
          source: 'label',
          application_number: uniqueStrings(openfda.application_number)[0] ?? null,
          sponsor: uniqueStrings(openfda.manufacturer_name)[0] ?? null,
          brand_names: uniqueStrings(openfda.brand_name),
          generic_names: uniqueStrings(openfda.generic_name),
          active_ingredients: uniqueStrings(openfda.substance_name),
          dosage_forms: [],
          routes: uniqueStrings(openfda.route),
          pharm_class_epc: uniqueStrings(openfda.pharm_class_epc),
          pharm_class_moa: uniqueStrings(openfda.pharm_class_moa),
          unii: uniqueStrings(openfda.unii),
          rxcui: uniqueStrings(openfda.rxcui),
          spl_set_ids: Array.from(setIds),
          product_ndcs: uniqueStrings(openfda.product_ndc)
        };
        candidates.push({ ...baseCand, rank: scoreCandidate(baseCand, normalizedQuery) });
      }

      candidates.sort((a, b) => a.rank - b.rank || a.active_ingredients.length - b.active_ingredients.length);

      // Keep only top-rank matches in the canonical identity; move lower-rank / combination products to other_matched_products
      const bestRank = candidates.length > 0 ? candidates[0].rank : 2;
      const primaryCandidates = candidates.filter((c) => c.rank === bestRank);
      const otherCandidates = candidates.filter((c) => c.rank > bestRank);

      const brandNames = new Set<string>();
      const genericNames = new Set<string>();
      const activeIngredients = new Set<string>();
      const sponsors = new Set<string>();
      const applicationNumbers = new Set<string>();
      const routes = new Set<string>();
      const dosageForms = new Set<string>();
      const pharmClassEpc = new Set<string>();
      const pharmClassMoa = new Set<string>();
      const unii = new Set<string>();
      const rxcui = new Set<string>();
      const splSetIds = new Set<string>();
      const productNdcs = new Set<string>();
      const blaNumbers = new Set<string>();

      for (const c of primaryCandidates) {
        if (c.application_number) applicationNumbers.add(c.application_number);
        if (c.sponsor) sponsors.add(c.sponsor);
        c.brand_names.forEach((v) => brandNames.add(v));
        c.generic_names.forEach((v) => genericNames.add(v));
        c.active_ingredients.forEach((v) => activeIngredients.add(v));
        c.dosage_forms.forEach((v) => dosageForms.add(v));
        c.routes.forEach((v) => routes.add(v));
        c.pharm_class_epc.forEach((v) => pharmClassEpc.add(v));
        c.pharm_class_moa.forEach((v) => pharmClassMoa.add(v));
        c.unii.forEach((v) => unii.add(v));
        c.rxcui.forEach((v) => rxcui.add(v));
        c.spl_set_ids.forEach((v) => splSetIds.add(v));
        c.product_ndcs.forEach((v) => productNdcs.add(v));
      }

      let orangeBookMatches = 0;
      let purpleBookMatches = 0;
      let localDbDates: { orangeBookDate?: string; purpleBookDate?: string } | null = null;

      if (params.include_orange_purple_book !== false && !cancellationToken?.isCancelled) {
        try {
          const opb = getOrangePurpleBookService();
          await opb.ensureReady();
          const ob = opb.searchOrangeBook(query, false);
          orangeBookMatches = ob.brandProducts.length;
          for (const p of ob.brandProducts.slice(0, 20)) {
            const isExactOb =
              p.tradeName.toUpperCase() === normalizedQuery ||
              p.ingredient.toUpperCase() === normalizedQuery;
            if (isExactOb || primaryCandidates.length === 0) {
              if (p.tradeName) brandNames.add(p.tradeName);
              if (p.ingredient) activeIngredients.add(p.ingredient);
              if (p.applNo) applicationNumbers.add(`${p.applType === 'A' ? 'ANDA' : 'NDA'}${p.applNo}`);
              if (p.dosageForm) dosageForms.add(p.dosageForm);
              if (p.route) routes.add(p.route);
            }
          }
          try {
            const pb = opb.searchPurpleBook(query);
            purpleBookMatches = pb.totalCount;
            for (const b of [...(pb.referenceProducts || []), ...pb.biosimilars].slice(0, 20)) {
              const isExactPb =
                b.proprietaryName.toUpperCase() === normalizedQuery ||
                b.properName.toUpperCase() === normalizedQuery ||
                `BLA${b.blaNumber}` === normalizedQuery.replace(/\s+/g, '');
              if (isExactPb || primaryCandidates.length === 0) {
                if (b.proprietaryName) brandNames.add(b.proprietaryName);
                if (b.properName) genericNames.add(b.properName);
                if (b.blaNumber) {
                  blaNumbers.add(b.blaNumber);
                  applicationNumbers.add(`BLA${b.blaNumber}`);
                }
              }
            }
          } catch {
            // Purple Book may be unavailable
          }
          const meta = opb.getMetadata();
          if (meta) {
            localDbDates = {
              orangeBookDate: meta.orangeBookDate,
              purpleBookDate: meta.purpleBookDate
            };
          }
        } catch {
          // Local DB optional; OpenFDA results still returned
        }
      }

      if (cancellationToken?.isCancelled) {
        throw new Error(`Operation cancelled: ${cancellationToken.reason || 'No reason provided'}`);
      }

      // Derive BLA numbers from ALL collected application_numbers (not only Purple Book)
      for (const appNo of applicationNumbers) {
        const match = /^BLA(\d+)$/i.exec(appNo.replace(/\s+/g, ''));
        if (match) {
          blaNumbers.add(match[1]);
        }
      }

      // Detect ambiguity when primary matches span multiple distinct active-ingredient sets
      const distinctIngredientProfiles = new Set(
        primaryCandidates
          .map((c) => [...c.active_ingredients].map((i) => i.toUpperCase()).sort().join(' + '))
          .filter(Boolean)
      );
      const ambiguous = distinctIngredientProfiles.size > 1;

      const primaryGeneric = Array.from(activeIngredients)[0] || Array.from(genericNames)[0] || query;
      const primaryBrand = Array.from(brandNames)[0] || null;
      const matched =
        brandNames.size > 0 ||
        genericNames.size > 0 ||
        activeIngredients.size > 0 ||
        applicationNumbers.size > 0;

      const data = {
        query,
        matched,
        ambiguous,
        canonical: {
          primary_brand: primaryBrand,
          primary_ingredient: primaryGeneric,
          brand_names: Array.from(brandNames).slice(0, 20),
          generic_names: Array.from(genericNames).slice(0, 20),
          active_ingredients: Array.from(activeIngredients).slice(0, 20),
          sponsors: Array.from(sponsors).slice(0, 15),
          dosage_forms: Array.from(dosageForms).slice(0, 15),
          routes: Array.from(routes).slice(0, 15),
          pharm_class_epc: Array.from(pharmClassEpc).slice(0, 10),
          pharm_class_moa: Array.from(pharmClassMoa).slice(0, 10)
        },
        identifiers: {
          application_numbers: Array.from(applicationNumbers).slice(0, 25),
          bla_numbers: Array.from(blaNumbers).slice(0, 20),
          unii: Array.from(unii).slice(0, 10),
          rxcui: Array.from(rxcui).slice(0, 15),
          spl_set_ids: Array.from(splSetIds).slice(0, 10),
          product_ndcs: Array.from(productNdcs).slice(0, 20)
        },
        ...(otherCandidates.length > 0
          ? {
              other_matched_products: otherCandidates.slice(0, 10).map((c) => ({
                application_number: c.application_number,
                brand_names: c.brand_names.slice(0, 3),
                active_ingredients: c.active_ingredients,
                sponsor: c.sponsor
              }))
            }
          : {}),
        cross_mcp_hints: ambiguous
          ? {
              note: 'Multiple distinct active-ingredient profiles matched; disambiguate before running cross-MCP queries.',
              candidate_profiles: Array.from(distinctIngredientProfiles).slice(0, 5)
            }
          : {
              chembl_query: primaryGeneric,
              open_targets_query: primaryGeneric,
              clinicaltrials_intervention: primaryBrand ? `${primaryGeneric} OR ${primaryBrand}` : primaryGeneric,
              pubmed_query: primaryBrand ? `"${primaryGeneric}"[tiab] OR "${primaryBrand}"[tiab]` : `"${primaryGeneric}"[tiab]`
            },
        provenance: {
          retrieved_at: new Date().toISOString(),
          sources: {
            drugsfda: drugsFda ? { status: 'ok', total_matching: drugsFda.total_results, effective_query: drugsFda.effective_query } : { status: 'failed' },
            label: labels ? { status: 'ok', total_matching: labels.total_results, effective_query: labels.effective_query } : { status: 'failed' },
            orange_purple_book: {
              included: params.include_orange_purple_book !== false,
              orange_book_brands: orangeBookMatches,
              purple_book_rows: purpleBookMatches,
              ...(localDbDates || {})
            }
          }
        }
      };

      return {
        success: true,
        data,
        metadata: {
          executionTime: Date.now() - startTime,
          requestId
        }
      };
    } catch (error) {
      const fdaError = errorHandler.handleUnexpectedError(error, 'ResolveDrugTool.execute', requestId);
      const wasCancelled = cancellationToken?.isCancelled || fdaError.code === 'OPERATION_CANCELLED';
      return {
        success: false,
        error: { error: fdaError.message, code: wasCancelled ? 'OPERATION_CANCELLED' : fdaError.code, success: false },
        metadata: { executionTime: Date.now() - startTime, requestId, cancelled: wasCancelled }
      };
    }
  }
}
