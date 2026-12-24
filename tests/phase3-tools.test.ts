import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { FdaApiClient } from '../src/api/client.js';
import { ResolveDrugTool, ResolveDrugParamsSchema } from '../src/tools/resolve-drug.js';
import { GetLabelSectionsTool, CompareLabelsTool, GetLabelSectionsParamsSchema } from '../src/tools/label-tools.js';
import { SummariseAdverseEventsTool, computeDisproportionality } from '../src/tools/faers-summary.js';
import { GetApprovalHistoryTool } from '../src/tools/approval-history.js';
import { ToolCancellationToken } from '../src/tools/base.js';

test('computeDisproportionality calculates accurate ROR, PRR, 95% CIs, and handles zero/low cells', () => {
  // a=50, b=950 (1000 drug reports), c=100, d=98900 (99000 other reports)
  const res = computeDisproportionality(50, 950, 100, 98900);
  // ROR = (50*98900)/(950*100) = 52.0526...
  assert.ok(res.ror !== null && Math.abs(res.ror - 52.053) < 0.01);
  // PRR = (50/1000)/(100/99000) = 49.5
  assert.equal(res.prr, 49.5);
  assert.ok(res.ror_ci95 !== null && res.ror_ci95[0] > 30 && res.ror_ci95[1] < 80);
  assert.equal(res.signal_flag, true);

  // Zero cell -> undefined ROR/PRR, no NaN/Infinity
  const zeroRes = computeDisproportionality(0, 100, 50, 10000);
  assert.equal(zeroRes.ror, null);
  assert.equal(zeroRes.prr, null);
  assert.equal(zeroRes.signal_flag, false);
  assert.ok(zeroRes.note?.includes('zero'));

  // Low count (a=2) -> signal_flag must be false even with high ROR
  const lowCount = computeDisproportionality(2, 10, 5, 10000);
  assert.equal(lowCount.signal_flag, false);

  // Negative cell (inconsistent counts) -> explicitly flagged, ror/prr null
  const inconsistent = computeDisproportionality(50, -5, 10, 1000);
  assert.equal(inconsistent.ror, null);
  assert.equal(inconsistent.prr, null);
  assert.equal(inconsistent.inconsistent_counts, true);
});

test('ResolveDrugTool extracts canonical identifiers and cross-MCP hints with provenance', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/drug/drugsfda.json')) {
        return new Response(
          JSON.stringify({
            meta: { results: { total: 1, skip: 0, limit: 10 } },
            results: [
              {
                application_number: 'NDA050467',
                sponsor_name: 'PFIZER',
                openfda: {
                  brand_name: ['ADRIAMYCIN'],
                  generic_name: ['DOXORUBICIN HYDROCHLORIDE'],
                  substance_name: ['DOXORUBICIN HYDROCHLORIDE'],
                  unii: ['82F2G7BL4E'],
                  rxcui: ['3639'],
                  pharm_class_epc: ['Anthracycline Topoisomerase Inhibitor [EPC]'],
                  spl_set_id: ['set-123'],
                },
                products: [
                  {
                    brand_name: 'ADRIAMYCIN',
                    dosage_form: 'INJECTABLE',
                    route: 'INTRAVENOUS',
                    active_ingredients: [{ name: 'DOXORUBICIN HYDROCHLORIDE', strength: '2MG/ML' }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ meta: { results: { total: 1, skip: 0, limit: 5 } }, results: [{ set_id: 'set-123' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const tool = new ResolveDrugTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const res = await (tool as any).execute({ query: 'Adriamycin', include_orange_purple_book: false }, 'res-1');
    assert.equal(res.success, true);
    assert.equal(res.data.matched, true);
    assert.equal(res.data.canonical.primary_brand, 'ADRIAMYCIN');
    assert.equal(res.data.canonical.primary_ingredient, 'DOXORUBICIN HYDROCHLORIDE');
    assert.deepEqual(res.data.identifiers.unii, ['82F2G7BL4E']);
    assert.deepEqual(res.data.identifiers.rxcui, ['3639']);
    assert.ok(res.data.cross_mcp_hints.pubmed_query.includes('DOXORUBICIN HYDROCHLORIDE'));
    assert.ok(res.data.provenance.retrieved_at);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GetLabelSectionsTool and CompareLabelsTool extract targeted sections with version provenance', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input)).toLowerCase();
      if (url.includes('doxil')) {
        return new Response(
          JSON.stringify({
            meta: { results: { total: 1, skip: 0, limit: 1 } },
            results: [
              {
                id: 'lbl-doxil',
                set_id: 'set-doxil',
                version: '15',
                effective_time: '20250210',
                openfda: { brand_name: ['DOXIL'], generic_name: ['DOXORUBICIN HYDROCHLORIDE'] },
                boxed_warning: ['CARDIOMYOPATHY AND INFUSION-RELATED REACTIONS'],
                indications_and_usage: ['Ovarian cancer, AIDS-related Kaposi sarcoma, Multiple myeloma'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('adriamycin')) {
        return new Response(
          JSON.stringify({
            meta: { results: { total: 1, skip: 0, limit: 1 } },
            results: [
              {
                id: 'lbl-adr',
                set_id: 'set-adr',
                version: '8',
                effective_time: '20241101',
                openfda: { brand_name: ['ADRIAMYCIN'], generic_name: ['DOXORUBICIN HYDROCHLORIDE'] },
                boxed_warning: ['CARDIOMYOPATHY, SECONDARY MALIGNANCIES, EXTRAVASATION'],
                indications_and_usage: ['Acute lymphoblastic leukemia, breast carcinoma'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'No matches found!' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const client = new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false });
    const getTool = new GetLabelSectionsTool(client);
    const lblRes = await (getTool as any).execute(
      { drug_name: 'Doxil', sections: ['boxed_warning'], max_chars_per_section: 500, limit: 1 },
      'lbl-1'
    );
    assert.equal(lblRes.success, true);
    assert.equal(lblRes.data.labels[0].set_id, 'set-doxil');
    assert.equal(lblRes.data.labels[0].effective_date, '2025-02-10');
    assert.equal(lblRes.data.labels[0].sections.boxed_warning.text, 'CARDIOMYOPATHY AND INFUSION-RELATED REACTIONS');

    const cmpTool = new CompareLabelsTool(client);
    const cmpRes = await (cmpTool as any).execute(
      { drugs: ['Doxil', 'Adriamycin', 'NonexistentDrug'], sections: ['boxed_warning'], max_chars_per_section: 500 },
      'cmp-1'
    );
    assert.equal(cmpRes.success, true);
    assert.equal(cmpRes.data.drug_profiles[0].found, true);
    assert.equal(cmpRes.data.drug_profiles[1].found, true);
    assert.equal(cmpRes.data.drug_profiles[2].found, false);
    assert.ok(cmpRes.data.comparison_by_section.boxed_warning.Doxil.text.includes('INFUSION'));
    assert.ok(cmpRes.data.comparison_by_section.boxed_warning.Adriamycin.text.includes('EXTRAVASATION'));
    assert.equal(cmpRes.data.comparison_by_section.boxed_warning.NonexistentDrug, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SummariseAdverseEventsTool builds primary + comparator cohorts with 2x2 disproportionality', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('count=patient.reaction.reactionmeddrapt.exact')) {
        return new Response(
          JSON.stringify({ results: [{ term: 'CARDIOTOXICITY', count: 50 }, { term: 'NEUTROPENIA', count: 40 }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // Background total (no search param)
      if (!url.includes('search=')) {
        return new Response(
          JSON.stringify({ meta: { results: { total: 100000, skip: 0, limit: 1 } }, results: [{}] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // Drug + reaction
      if (url.includes('doxorubicin') && url.includes('CARDIOTOXICITY')) {
        return new Response(
          JSON.stringify({ meta: { results: { total: 50, skip: 0, limit: 1 } }, results: [{}] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('epirubicin') && url.includes('CARDIOTOXICITY')) {
        return new Response(
          JSON.stringify({ meta: { results: { total: 10, skip: 0, limit: 1 } }, results: [{}] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // Background reaction
      if (url.includes('CARDIOTOXICITY')) {
        return new Response(
          JSON.stringify({ meta: { results: { total: 150, skip: 0, limit: 1 } }, results: [{}] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // Drug total / outcomes
      return new Response(
        JSON.stringify({ meta: { results: { total: 1000, skip: 0, limit: 1 } }, results: [{}] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const tool = new SummariseAdverseEventsTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const res = await (tool as any).execute(
      {
        drug_name: 'doxorubicin',
        comparator_drug: 'epirubicin',
        reaction: 'Cardiotoxicity',
        suspect_only: true,
        serious_only: false,
        top_reactions_limit: 5,
      },
      'faers-1'
    );

    assert.equal(res.success, true);
    assert.equal(res.data.cohort.total_reports, 1000);
    assert.equal(res.data.cohort.disproportionality.signal_flag, true);
    assert.ok(res.data.cohort.disproportionality.ror > 40);
    assert.equal(res.data.comparator.drug_name, 'epirubicin');
    assert.ok(res.data.comparator.disproportionality.ror < res.data.cohort.disproportionality.ror);
    assert.ok(
      !res.data.cohort.effective_query.includes('drugcharacterization'),
      'Must not emit flattened drugcharacterization filter'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GetApprovalHistoryTool extracts original approvals, supplements, and review document PDFs', async () => {
  const originalFetch = globalThis.fetch;
  try {
    let capturedUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = decodeURIComponent(String(input));
      return new Response(
        JSON.stringify({
          meta: { results: { total: 1, skip: 0, limit: 5 } },
          results: [
            {
              application_number: 'NDA205552',
              sponsor_name: 'PHARMACYCLICS LLC',
              openfda: { brand_name: ['IMBRUVICA'], generic_name: ['IBRUTINIB'] },
              submissions: [
                {
                  submission_type: 'ORIG',
                  submission_number: '1',
                  submission_status: 'AP',
                  submission_status_date: '20131113',
                  review_priority: 'PRIORITY',
                  application_docs: [
                    {
                      id: 'doc-1',
                      type: 'Review',
                      date: '20131113',
                      url: 'https://www.accessdata.fda.gov/drugsatfda_docs/nda/2013/205552Orig1s000MedR.pdf',
                    },
                  ],
                },
                {
                  submission_type: 'SUPPL',
                  submission_number: '35',
                  submission_status: 'AP',
                  submission_status_date: '20220824',
                  application_docs: [],
                },
              ],
              products: [{ product_number: '001', brand_name: 'IMBRUVICA', dosage_form: 'CAPSULE' }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const tool = new GetApprovalHistoryTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const res = await (tool as any).execute({ application_number: '205552', include_supplements: true, limit: 5 }, 'app-1');
    assert.equal(res.success, true);
    assert.ok(capturedUrl.includes('NDA205552'));
    assert.equal(res.data.applications[0].original_approvals[0].status_date, '2013-11-13');
    assert.equal(res.data.applications[0].original_approvals[0].review_priority, 'PRIORITY');
    assert.equal(res.data.applications[0].recent_supplements.length, 1);
    assert.ok(res.data.applications[0].review_documents[0].url.endsWith('.pdf'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('built MCP stdio server publishes all 6 tools with readOnlyHint annotations and parameter descriptions', async () => {
  const buildEntry = path.resolve(process.cwd(), 'build/index.js');
  const srcToolsDir = path.resolve(process.cwd(), 'src/tools');
  assert.ok(fs.existsSync(buildEntry), 'build/index.js must exist');
  const buildMtime = fs.statSync(buildEntry).mtimeMs;
  for (const file of fs.readdirSync(srcToolsDir).filter((f) => f.endsWith('.ts'))) {
    const srcMtime = fs.statSync(path.join(srcToolsDir, file)).mtimeMs;
    assert.ok(
      buildMtime >= srcMtime - 1000,
      `build/index.js must be freshly compiled after src/tools/${file}`
    );
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [buildEntry],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'fda-mcp-p3-test', version: '1.0.0' });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'compare_labels',
      'fda_info',
      'get_approval_history',
      'get_label_sections',
      'resolve_drug',
      'summarise_adverse_events',
    ]);

    for (const t of tools) {
      assert.equal((t as any).annotations?.readOnlyHint, true, `${t.name} must advertise readOnlyHint: true`);
    }

    const resolveTool = tools.find((t) => t.name === 'resolve_drug');
    const queryProp = (resolveTool?.inputSchema as any)?.properties?.query;
    assert.ok(typeof queryProp?.description === 'string' && queryProp.description.length > 10);
  } finally {
    await client.close();
  }
});

test('Phase 3 Codex findings: TA separation, review_documents priority & format, single-ingredient ranking, BLA derivation, whitespace rejection, cancellation, and missing FAERS totals', async () => {
  const originalFetch = globalThis.fetch;

  // 1. Whitespace-only inputs are rejected by Zod schemas
  assert.equal(GetLabelSectionsParamsSchema.safeParse({ drug_name: '   ' }).success, false);
  assert.equal(ResolveDrugParamsSchema.safeParse({ query: '  \t ' }).success, false);

  try {
    // 2. Approval history separates TA tentative approvals, honors include_supplements=false, prioritizes ORIG docs, and classifies format
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          meta: { results: { total: 1, skip: 0, limit: 5 } },
          results: [
            {
              application_number: 'ANDA209015',
              sponsor_name: 'GENERIC CO',
              submissions: [
                {
                  submission_type: 'ORIG',
                  submission_number: '1',
                  submission_status: 'TA',
                  submission_status_date: '20210110',
                  application_docs: [
                    { id: 'd1', type: 'Review', date: '20210110', url: 'https://www.accessdata.fda.gov/review_index.htm' },
                  ],
                },
                {
                  submission_type: 'SUPPL',
                  submission_number: '2',
                  submission_status: 'AP',
                  submission_status_date: '20240501',
                  application_docs: [
                    { id: 'd2', type: 'Label', date: '20240501', url: 'https://www.accessdata.fda.gov/suppl_label.pdf' },
                  ],
                },
              ],
              products: [],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    const appTool = new GetApprovalHistoryTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const appRes = await (appTool as any).execute({ application_number: 'ANDA209015', include_supplements: false, limit: 5 }, 'ta-1');
    assert.equal(appRes.success, true);
    assert.equal(appRes.data.applications[0].original_approvals.length, 0, 'TA must NOT appear in original_approvals');
    assert.equal(appRes.data.applications[0].other_original_submissions.length, 1);
    assert.equal(appRes.data.applications[0].other_original_submissions[0].status, 'TA');
    assert.equal(appRes.data.applications[0].review_documents.length, 1, 'include_supplements=false must omit supplement docs');
    assert.equal(appRes.data.applications[0].review_documents[0].format, 'webpage');

    // 3. ResolveDrugTool ranks single-ingredient exact match above combo product and derives BLA number without Purple Book
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/drug/drugsfda.json')) {
        return new Response(
          JSON.stringify({
            meta: { results: { total: 2, skip: 0, limit: 10 } },
            results: [
              // Combination product returned first by OpenFDA
              {
                application_number: 'BLA761999',
                sponsor_name: 'MERCK',
                openfda: { brand_name: ['KEYTRUDA COMBO'], substance_name: ['PEMBROLIZUMAB', 'BERAHYALURONIDASE ALFA'] },
                products: [
                  {
                    brand_name: 'KEYTRUDA COMBO',
                    active_ingredients: [{ name: 'PEMBROLIZUMAB' }, { name: 'BERAHYALURONIDASE ALFA' }],
                  },
                ],
              },
              // Exact single-ingredient match returned second
              {
                application_number: 'BLA125514',
                sponsor_name: 'MERCK',
                openfda: { brand_name: ['KEYTRUDA'], substance_name: ['PEMBROLIZUMAB'] },
                products: [
                  {
                    brand_name: 'KEYTRUDA',
                    active_ingredients: [{ name: 'PEMBROLIZUMAB' }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'No matches found!' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const resolveTool = new ResolveDrugTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const resPembro = await (resolveTool as any).execute({ query: 'pembrolizumab', include_orange_purple_book: false }, 'pembro-1');
    assert.equal(resPembro.success, true);
    assert.deepEqual(resPembro.data.canonical.active_ingredients, ['PEMBROLIZUMAB']);
    assert.deepEqual(resPembro.data.identifiers.bla_numbers, ['125514']);
    assert.equal(resPembro.data.other_matched_products.length, 1);

    // 4. Cancellation returns success: false and cancelled: true (never silent success)
    const ac = new AbortController();
    ac.abort();
    const token = new ToolCancellationToken(ac.signal);
    const cancelledRes = await (resolveTool as any).execute(
      { query: 'pembrolizumab', include_orange_purple_book: false },
      'cancel-1',
      token
    );
    assert.equal(cancelledRes.success, false);
    assert.equal(cancelledRes.metadata.cancelled, true);

    // 5. Missing meta.results.total in FAERS count throws instead of substituting 1
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ results: [{}] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const faersTool = new SummariseAdverseEventsTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const badFaers = await (faersTool as any).execute({ drug_name: 'aspirin', serious_only: false, top_reactions_limit: 5 }, 'faers-bad');
    assert.equal(badFaers.success, false);
    assert.match(badFaers.error?.error || '', /meta\.results\.total/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ResolveDrugTool ranks products individually within one application and safeExecute rejects post-await cancellation', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Single NDA containing product A and product A+B -> canonical keeps only A, A+B goes to other_matched_products
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/drug/drugsfda.json')) {
        return new Response(
          JSON.stringify({
            meta: { results: { total: 1, skip: 0, limit: 10 } },
            results: [
              {
                application_number: 'NDA999001',
                sponsor_name: 'TESTCO',
                products: [
                  { brand_name: 'DRUGA', active_ingredients: [{ name: 'DRUGA' }] },
                  { brand_name: 'DRUGA PLUS', active_ingredients: [{ name: 'DRUGA' }, { name: 'DRUGB' }] },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'No matches found!' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const resolveTool = new ResolveDrugTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const r = await (resolveTool as any).execute({ query: 'DRUGA', include_orange_purple_book: false }, 'multi-prod-1');
    assert.equal(r.success, true);
    assert.deepEqual(r.data.canonical.active_ingredients, ['DRUGA']);
    assert.equal(r.data.other_matched_products.length, 1);

    // 2. safeExecute rejects when caller aborts during upstream fetch even if mock resolves
    const ac = new AbortController();
    globalThis.fetch = (async () => {
      ac.abort();
      return new Response(
        JSON.stringify({ meta: { results: { total: 0, skip: 0, limit: 5 } }, results: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const appTool = new GetApprovalHistoryTool(new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false }));
    const mcpRes = await (appTool as any).safeExecute({ application_number: 'NDA205552' }, ac.signal);
    assert.equal(mcpRes.isError, true, 'Cancelled safeExecute must return isError: true');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
