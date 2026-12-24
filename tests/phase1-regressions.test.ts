import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FdaApiClient } from '../src/api/client.js';
import { McpFdaRequestParamsSchema } from '../src/types/mcp-schemas.js';
import { OrangePurpleBookService } from '../src/services/orange-purple-book/index.js';
import { buildDatabase, SCHEMA_VERSION } from '../src/services/orange-purple-book/database-builder.js';
import { FdaInfoTool } from '../src/tools/fda-info.js';
import { RateLimiter, toolRateLimiter } from '../src/utils/rate-limiter.js';
import { errorHandler } from '../src/errors/index.js';
import { FdaErrorType } from '../src/types/index.js';
import { ActiveRecallsResource } from '../src/resources/active-recalls.js';
import { CurrentShortagesResource } from '../src/resources/current-shortages.js';
import { TopDrugsByAdverseEventsResource } from '../src/resources/trending-adverse-events.js';
import type {
  OrangeBookProduct,
  OrangeBookPatent,
  OrangeBookExclusivity,
  PurpleBookBiologic,
  DatabaseMetadata,
} from '../src/types/orange-purple-book/index.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fda-mcp-p1-'));
}

test('FdaSearchTermSchema allows quoted multi-word queries and rejects control/angle chars', () => {
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({
      method: 'lookup_drug',
      search_type: 'adverse_events',
      search_term: 'patient.drug.medicinalproduct:"trastuzumab deruxtecan"',
    }).success,
    true
  );
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({
      method: 'lookup_drug',
      search_term: '<script>alert(1)</script>',
    }).success,
    false
  );
  // lookup_device without search_type is valid (defaults to device_registration at runtime)
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({
      method: 'lookup_device',
      search_term: 'pacemaker',
    }).success,
    true
  );
  // substance search_type is accepted
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({
      method: 'lookup_drug',
      search_type: 'substance',
      search_term: 'doxorubicin',
    }).success,
    true
  );
});

test('FdaApiClient compiles FAERS filters, wraps raw OR clauses, and rejects FAERS filters on non-AE endpoints', () => {
  const client = new FdaApiClient({ retryAttempts: 0 });
  const qp = (client as any).buildQueryParams({
    method: 'lookup_drug',
    search_type: 'adverse_events',
    search_term: 'doxorubicin',
    serious: '1',
    seriousness_death: '1',
    patient_sex: '2',
    receivedate: '[20240101 TO 20241231]',
    drug_characterization: '1',
    reaction_meddra_pt: 'Cardiotoxicity',
    pharm_class: 'Anthracycline',
  }) as URLSearchParams;

  const search = qp.get('search') || '';
  assert.ok(search.includes('serious:1'));
  assert.ok(search.includes('seriousnessdeath:1'));
  assert.ok(search.includes('patient.patientsex:2'));
  assert.ok(search.includes('receivedate:[20240101 TO 20241231]'));
  assert.ok(search.includes('patient.drug.drugcharacterization:1'));
  assert.ok(search.includes('patient.reaction.reactionmeddrapt:"Cardiotoxicity"'));
  assert.ok(search.includes('patient.drug.openfda.pharm_class_epc:"Anthracycline"'));

  // Raw OR query combined with a filter must be parenthesized
  const qpOr = (client as any).buildQueryParams({
    method: 'lookup_drug',
    search_type: 'adverse_events',
    search_term: 'patient.drug.medicinalproduct:"DOXORUBICIN" OR patient.drug.medicinalproduct:"ADRIAMYCIN"',
    serious: '1',
  }) as URLSearchParams;
  assert.equal(
    qpOr.get('search'),
    '(patient.drug.medicinalproduct:"DOXORUBICIN" OR patient.drug.medicinalproduct:"ADRIAMYCIN") AND serious:1'
  );

  // Raw OR query with already-parenthesized branches must still be wrapped as a whole
  const qpParenOr = (client as any).buildQueryParams({
    method: 'lookup_drug',
    search_type: 'adverse_events',
    search_term: '(occurcountry:US) OR (occurcountry:AU)',
    serious: '1',
  }) as URLSearchParams;
  assert.equal(
    qpParenOr.get('search'),
    '((occurcountry:US) OR (occurcountry:AU)) AND serious:1'
  );

  // FAERS filters on label endpoint must fail explicitly rather than being silently ignored
  assert.throws(
    () =>
      (client as any).buildQueryParams({
        method: 'lookup_drug',
        search_type: 'label',
        search_term: 'doxorubicin',
        serious: '1',
      }),
    /only supported when search_type is "adverse_events"/i
  );
});

test('FdaApiClient builds endpoint-specific queries for all 7 device search types', () => {
  const client = new FdaApiClient({ retryAttempts: 0 });
  const cases: Array<[string, string]> = [
    ['device_registration', 'registration.name:"pacemaker"'],
    ['device_pma', 'trade_name:"pacemaker"'],
    ['device_510k', 'device_name:"pacemaker"'],
    ['device_udi', 'brand_name:"pacemaker"'],
    ['device_recalls', 'product_description:"pacemaker"'],
    ['device_adverse_events', 'device.brand_name:"pacemaker"'],
    ['device_classification', 'medical_specialty_description:"pacemaker"'],
  ];

  for (const [searchType, expectedFragment] of cases) {
    const qp = (client as any).buildQueryParams({
      method: 'lookup_device',
      search_type: searchType,
      search_term: 'pacemaker',
    }) as URLSearchParams;
    const search = qp.get('search') || '';
    assert.ok(
      search.includes(expectedFragment),
      `Expected ${searchType} search "${search}" to contain "${expectedFragment}"`
    );
  }
});

test('FdaApiClient treats OpenFDA 404 NOT_FOUND as zero results and retries 429 + network errors', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. 404 NOT_FOUND -> zero results
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'No matches found!' } }), {
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const clientNoRetry = new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: false });
    const emptyRes = await clientNoRetry.search(
      { method: 'lookup_drug', search_type: 'label', search_term: 'nonexistent-drug-xyz' },
      'req-404'
    );
    assert.equal(emptyRes.success, true);
    assert.equal(emptyRes.total_results, 0);
    assert.deepEqual(emptyRes.results, []);

    // 2. 429 -> retries and succeeds on 2nd attempt
    let attempts429 = 0;
    globalThis.fetch = (async () => {
      attempts429++;
      if (attempts429 === 1) {
        return new Response(JSON.stringify({ error: { code: 'OVER_RATE_LIMIT', message: 'Too many requests' } }), {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'content-type': 'application/json', 'retry-after': '0.01' },
        });
      }
      return new Response(JSON.stringify({ meta: { results: { total: 1, skip: 0, limit: 1 } }, results: [{ id: 'ok' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const clientRetry = new FdaApiClient({ retryAttempts: 2, deduplicationEnabled: false });
    const retryRes = await clientRetry.search(
      { method: 'lookup_drug', search_type: 'label', search_term: 'doxorubicin', limit: 1 },
      'req-429'
    );
    assert.equal(attempts429, 2);
    assert.equal(retryRes.results.length, 1);

    // 3. Node fetch TypeError with ECONNREFUSED cause is classified as retryable NETWORK_ERROR
    const connErr = new TypeError('fetch failed');
    (connErr as any).cause = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' };
    const handled = errorHandler.handleApiError(connErr, 'search', 'req-net');
    assert.equal(handled.type, FdaErrorType.NETWORK_ERROR);
    assert.equal(errorHandler.isRetryableError(handled), true);

    // 4. Retry-After > 60s must NOT be retried prematurely
    const longRateLimit = errorHandler.createError(
      FdaErrorType.RATE_LIMIT_ERROR,
      'Rate limited for 120s',
      'FDA_429',
      { status: 429, retryAfterMs: 120_000 }
    );
    assert.equal(errorHandler.isRetryableError(longRateLimit), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Orange Book classifies all A-rated injectables (AP), separates formulations, aggregates multi-NDA LOE, and excludes delisted/duplicate patents', async () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'orange-purple-book.db');
    const y = new Date().getFullYear();

    const products: OrangeBookProduct[] = [
      // Conventional injectable doxorubicin RLD
      {
        ingredient: 'DOXORUBICIN HYDROCHLORIDE',
        dosageForm: 'INJECTABLE',
        route: 'INJECTION',
        tradeName: 'ADRIAMYCIN',
        applicant: 'PFIZER',
        applicantFullName: 'PFIZER INC',
        strength: '2MG/ML',
        applType: 'N',
        applNo: '050467',
        productNo: '001',
        teCode: '',
        approvalDate: 'Aug 7, 1974',
        rld: 'Yes',
        rs: 'Yes',
        type: 'RX',
      },
      // AP-rated generic injectable (must be in teRatedGenerics)
      {
        ingredient: 'DOXORUBICIN HYDROCHLORIDE',
        dosageForm: 'INJECTABLE',
        route: 'INJECTION',
        tradeName: 'DOXORUBICIN HYDROCHLORIDE',
        applicant: 'FRESENIUS',
        applicantFullName: 'FRESENIUS KABI',
        strength: '2MG/ML',
        applType: 'A',
        applNo: '062921',
        productNo: '001',
        teCode: 'AP',
        approvalDate: 'Mar 17, 1989',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
      // Liposomal AB-rated generic (different formulation -> must be in otherFormulationGenerics)
      {
        ingredient: 'DOXORUBICIN HYDROCHLORIDE',
        dosageForm: 'INJECTABLE, LIPOSOMAL',
        route: 'INJECTION',
        tradeName: 'DOXORUBICIN HYDROCHLORIDE',
        applicant: 'SUN PHARMA',
        applicantFullName: 'SUN PHARMA',
        strength: '2MG/ML',
        applType: 'A',
        applNo: '203263',
        productNo: '001',
        teCode: 'AB',
        approvalDate: 'Feb 4, 2013',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
      // Multi-NDA brand (2 NDAs for MULTIBRAND)
      {
        ingredient: 'IBRUTINIB',
        dosageForm: 'CAPSULE',
        route: 'ORAL',
        tradeName: 'MULTIBRAND',
        applicant: 'PHARMACYCLICS',
        applicantFullName: 'PHARMACYCLICS LLC',
        strength: '140MG',
        applType: 'N',
        applNo: '205552',
        productNo: '001',
        teCode: '',
        approvalDate: 'Nov 13, 2013',
        rld: 'Yes',
        rs: 'Yes',
        type: 'RX',
      },
      {
        ingredient: 'IBRUTINIB',
        dosageForm: 'TABLET',
        route: 'ORAL',
        tradeName: 'MULTIBRAND',
        applicant: 'PHARMACYCLICS',
        applicantFullName: 'PHARMACYCLICS LLC',
        strength: '420MG',
        applType: 'N',
        applNo: '210563',
        productNo: '001',
        teCode: '',
        approvalDate: 'Feb 16, 2018',
        rld: 'Yes',
        rs: 'No',
        type: 'RX',
      },
    ];

    const patents: OrangeBookPatent[] = [
      // Duplicate across product numbers and use codes on NDA 205552
      {
        applType: 'N',
        applNo: '205552',
        productNo: '001',
        patentNo: '99990001',
        patentExpireDate: `Jun 1, ${y + 3}`,
        drugSubstanceFlag: 'Y',
        drugProductFlag: '',
        patentUseCode: 'U-100',
        delistFlag: '',
        submissionDate: 'Jan 1, 2020',
      },
      {
        applType: 'N',
        applNo: '205552',
        productNo: '002',
        patentNo: '99990001',
        patentExpireDate: `Jun 1, ${y + 3}`,
        drugSubstanceFlag: 'Y',
        drugProductFlag: '',
        patentUseCode: 'U-101',
        delistFlag: '',
        submissionDate: 'Jan 1, 2020',
      },
      // Delisted patent with later date (must be excluded!)
      {
        applType: 'N',
        applNo: '205552',
        productNo: '001',
        patentNo: '99990099',
        patentExpireDate: `Dec 31, ${y + 12}`,
        drugSubstanceFlag: '',
        drugProductFlag: 'Y',
        patentUseCode: 'U-999',
        delistFlag: 'Y',
        submissionDate: 'Jan 1, 2020',
      },
      // Active patent on second NDA 210563
      {
        applType: 'N',
        applNo: '210563',
        productNo: '001',
        patentNo: '99990002',
        patentExpireDate: `Aug 15, ${y + 4}`,
        drugSubstanceFlag: '',
        drugProductFlag: 'Y',
        patentUseCode: 'U-200',
        delistFlag: '',
        submissionDate: 'Jan 1, 2021',
      },
    ];

    const exclusivity: OrangeBookExclusivity[] = [];

    const purpleBook: PurpleBookBiologic[] = [
      {
        blaNumber: '761118',
        productNumber: '001',
        productPresentation: 'Autoinjector',
        licenseType: '351(k) Interchangeable',
        properName: 'adalimumab-afzb',
        proprietaryName: 'Abrilada',
        dateOfLicensure: 'November 15, 2019',
        licensureStatus: 'Licensed',
        marketingStatus: 'Rx',
        applicant: 'Pfizer Inc.',
        applicantFullName: 'Pfizer Inc.',
        strength: '40MG/0.8ML',
        dosageForm: 'Injection',
        routeOfAdministration: 'Subcutaneous',
        referenceProduct: '',
        referenceProductProperName: 'adalimumab',
        referenceProductProprietaryName: 'Humira',
        biosimilar: 'Yes',
        interchangeable: 'Yes',
        interchangeableDate: 'October 4, 2023',
        exclusivityExpirationDate: '',
        orphanExclusivity: '',
        pediatricExclusivity: '',
      },
      {
        blaNumber: '761088',
        productNumber: '001',
        productPresentation: 'Vial',
        licenseType: '351(k) Biosimilar',
        properName: 'trastuzumab-qyyp',
        proprietaryName: 'Trazimera',
        dateOfLicensure: 'March 11, 2019',
        licensureStatus: 'Licensed',
        marketingStatus: 'Rx',
        applicant: 'Pfizer Inc.',
        applicantFullName: 'Pfizer Inc.',
        strength: '420MG',
        dosageForm: 'Injection',
        routeOfAdministration: 'Intravenous',
        referenceProduct: '',
        referenceProductProperName: 'trastuzumab',
        referenceProductProprietaryName: 'Herceptin',
        biosimilar: 'Yes',
        interchangeable: 'No',
        interchangeableDate: '',
        exclusivityExpirationDate: '',
        orphanExclusivity: '',
        pediatricExclusivity: '',
      },
    ];

    const now = new Date().toISOString();
    const metadata: DatabaseMetadata = {
      version: now.slice(0, 7),
      schemaVersion: SCHEMA_VERSION,
      orangeBookDate: now.split('T')[0],
      purpleBookDate: now.split('T')[0],
      purpleBookStatus: 'ok',
      createdAt: now,
      updatedAt: now,
    };

    buildDatabase(dbPath, { products, patents, exclusivity }, purpleBook, metadata);

    const service = new OrangePurpleBookService(dir);
    await service.ensureReady();

    // 1. AP-rated injectable is teRatedGenerics; liposomal AB-rated is separated into otherFormulationGenerics
    const te = service.getTherapeuticEquivalents('Adriamycin');
    assert.equal(te.referenceListedDrug?.tradeName, 'ADRIAMYCIN');
    assert.equal(te.teRatedGenerics.length, 1);
    assert.equal(te.teRatedGenerics[0].teCode, 'AP');
    assert.equal(te.nonTeGenerics.length, 0);
    assert.equal(te.otherFormulationGenerics?.length, 1);
    assert.equal(te.otherFormulationGenerics?.[0].dosageForm, 'INJECTABLE, LIPOSOMAL');

    // 2. Multi-NDA patent cliff aggregates both NDAs whether queried by brand OR by ingredient
    const cliffByBrand = service.analyzePatentCliff('MULTIBRAND', 10);
    const cliffByIngredient = service.analyzePatentCliff('ibrutinib', 10);
    for (const cliff of [cliffByBrand, cliffByIngredient]) {
      assert.equal(cliff.applicationsAnalyzed?.length, 2);
      assert.equal(cliff.patents.length, 2);
      assert.equal(cliff.patentCliffAnalysis.latestListedExpiry, `Aug 15, ${y + 4}`);
      assert.ok(!cliff.patents.some((p) => p.no === '99990099'), 'Delisted patent must be excluded');
      const deduped = cliff.patents.find((p) => p.no === '99990001');
      assert.deepEqual(deduped?.useCodes?.sort(), ['U-100', 'U-101']);
      assert.deepEqual(deduped?.productNos?.sort(), ['001', '002']);
      assert.ok(cliff.patentCliffAnalysis.disclaimer.includes('litigation'));
    }

    // 3. Purple Book ambiguous applicant query does not merge unrelated reference products
    const ambig = service.getBiosimilarInterchangeability('Pfizer');
    assert.equal(ambig.ambiguous, true);
    assert.equal(ambig.referenceProductFamilies?.length, 2);
    assert.equal(ambig.interchangeableBiosimilars.length, 0);

    // 4. Direct reference product query returns only that reference product's biosimilars
    const humira = service.getBiosimilarInterchangeability('Humira');
    assert.equal(humira.ambiguous, false);
    assert.equal(humira.interchangeableBiosimilars.length, 1);
    assert.equal(humira.interchangeableBiosimilars[0].proprietaryName, 'Abrilada');

    service.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RateLimiter allows exactly maxRequests before marking exceeded', () => {
  const limiter = RateLimiter.getInstance();
  limiter.resetAll();
  limiter.setOptions({ maxRequests: 3, windowMs: 60000 });

  try {
    const r1 = limiter.consume('test-id');
    const r2 = limiter.consume('test-id');
    const r3 = limiter.consume('test-id');
    const r4 = limiter.consume('test-id');

    assert.equal(r1.isExceeded, false);
    assert.equal(r2.isExceeded, false);
    assert.equal(r3.isExceeded, false);
    assert.equal(r3.remaining, 0);
    assert.equal(r4.isExceeded, true);
  } finally {
    limiter.resetAll();
    limiter.setOptions({ maxRequests: 60, windowMs: 60000 });
  }
});

test('FdaInfoTool computes exact has_more_results and formats count queries cleanly', () => {
  const tool = new FdaInfoTool();

  // Exact final page of 10 out of 10 -> has_more_results must be false
  const exactEnd = (tool as any).processApiResponse(
    {
      results: Array.from({ length: 10 }, (_, i) => ({ id: i })),
      metadata: { total: 10, skip: 0, limit: 10 },
    },
    { method: 'lookup_drug', search_term: 'aspirin', search_type: 'general', limit: 10 }
  );
  assert.equal(exactEnd.enhanced_metadata.has_more_results, false);

  // Non-final page of 10 out of 25 -> has_more_results must be true
  const moreLeft = (tool as any).processApiResponse(
    {
      results: Array.from({ length: 10 }, (_, i) => ({ id: i })),
      metadata: { total: 25, skip: 0, limit: 10 },
    },
    { method: 'lookup_drug', search_term: 'aspirin', search_type: 'general', limit: 10 }
  );
  assert.equal(moreLeft.enhanced_metadata.has_more_results, true);

  // Non-zero skip offset: skip 10 + 10 returned === 20 total -> has_more_results must be false
  const offsetEnd = (tool as any).processApiResponse(
    {
      results: Array.from({ length: 10 }, (_, i) => ({ id: i })),
      metadata: { total: 20, skip: 10, limit: 10 },
    },
    { method: 'lookup_drug', search_term: 'aspirin', search_type: 'general', limit: 10, skip: 10 }
  );
  assert.equal(offsetEnd.enhanced_metadata.has_more_results, false);

  // Non-zero skip offset with more remaining: skip 10 + 10 < 25 -> has_more_results must be true
  const offsetMore = (tool as any).processApiResponse(
    {
      results: Array.from({ length: 10 }, (_, i) => ({ id: i })),
      metadata: { total: 25, skip: 10, limit: 10 },
    },
    { method: 'lookup_drug', search_term: 'aspirin', search_type: 'general', limit: 10, skip: 10 }
  );
  assert.equal(offsetMore.enhanced_metadata.has_more_results, true);

  // Count aggregation query -> distinct metadata, no bogus "Found N drugs"
  const countRes = (tool as any).processApiResponse(
    {
      results: [
        { term: 'NAUSEA', count: 500 },
        { term: 'FATIGUE', count: 300 },
      ],
      metadata: { total: 2, skip: 0, limit: 10 },
    },
    {
      method: 'lookup_drug',
      search_term: 'doxorubicin',
      search_type: 'adverse_events',
      count: 'patient.reaction.reactionmeddrapt.exact',
    }
  );
  assert.equal(countRes.enhanced_metadata.result_type, 'count_aggregation');
  assert.equal(countRes.enhanced_metadata.bucket_count, 2);
  assert.ok(String(countRes.summary).includes('count buckets'));
});

test('Orange Book separates numbered TE groups (AB1 vs AB2) and strengths, and Purple Book disambiguates direct proper-name families (denosumab)', async () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'orange-purple-book.db');
    const products: OrangeBookProduct[] = [
      {
        ingredient: 'NIFEDIPINE',
        dosageForm: 'TABLET, EXTENDED RELEASE',
        route: 'ORAL',
        tradeName: 'PROCARDIA XL',
        applicant: 'PFIZER',
        applicantFullName: 'PFIZER INC',
        strength: '30MG',
        applType: 'N',
        applNo: '019684',
        productNo: '001',
        teCode: 'AB2',
        approvalDate: 'Sep 6, 1989',
        rld: 'Yes',
        rs: 'Yes',
        type: 'RX',
      },
      // Exact match: AB2, 30MG -> teRatedGenerics
      {
        ingredient: 'NIFEDIPINE',
        dosageForm: 'TABLET, EXTENDED RELEASE',
        route: 'ORAL',
        tradeName: 'NIFEDIPINE',
        applicant: 'MYLAN',
        applicantFullName: 'MYLAN',
        strength: '30MG',
        applType: 'A',
        applNo: '075269',
        productNo: '001',
        teCode: 'AB2',
        approvalDate: 'Dec 4, 2000',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
      // Same TE group (AB2) but different strength (60MG) -> otherStrengthTeRatedGenerics
      {
        ingredient: 'NIFEDIPINE',
        dosageForm: 'TABLET, EXTENDED RELEASE',
        route: 'ORAL',
        tradeName: 'NIFEDIPINE',
        applicant: 'MYLAN',
        applicantFullName: 'MYLAN',
        strength: '60MG',
        applType: 'A',
        applNo: '075269',
        productNo: '002',
        teCode: 'AB2',
        approvalDate: 'Dec 4, 2000',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
      // Incompatible numbered TE group (AB1, 30MG) -> otherTeGroupGenerics
      {
        ingredient: 'NIFEDIPINE',
        dosageForm: 'TABLET, EXTENDED RELEASE',
        route: 'ORAL',
        tradeName: 'NIFEDIPINE',
        applicant: 'BIOCRAFT',
        applicantFullName: 'BIOCRAFT',
        strength: '30MG',
        applType: 'A',
        applNo: '075128',
        productNo: '001',
        teCode: 'AB1',
        approvalDate: 'Mar 10, 2000',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
    ];

    const purpleBook: PurpleBookBiologic[] = [
      {
        blaNumber: '761362',
        productNumber: '001',
        productPresentation: 'Prefilled Syringe',
        licenseType: '351(k) Interchangeable',
        properName: 'denosumab-bddz',
        proprietaryName: 'Jubbonti',
        dateOfLicensure: 'March 5, 2024',
        licensureStatus: 'Licensed',
        marketingStatus: 'Rx',
        applicant: 'Sandoz Inc.',
        applicantFullName: 'Sandoz Inc.',
        strength: '60MG/ML',
        dosageForm: 'Injection',
        routeOfAdministration: 'Subcutaneous',
        referenceProduct: '',
        referenceProductProperName: 'denosumab',
        referenceProductProprietaryName: 'Prolia',
        biosimilar: 'Yes',
        interchangeable: 'Yes',
        interchangeableDate: 'March 5, 2024',
        exclusivityExpirationDate: '',
        orphanExclusivity: '',
        pediatricExclusivity: '',
      },
      {
        blaNumber: '761362',
        productNumber: '002',
        productPresentation: 'Vial',
        licenseType: '351(k) Interchangeable',
        properName: 'denosumab-bddz',
        proprietaryName: 'Wyost',
        dateOfLicensure: 'March 5, 2024',
        licensureStatus: 'Licensed',
        marketingStatus: 'Rx',
        applicant: 'Sandoz Inc.',
        applicantFullName: 'Sandoz Inc.',
        strength: '120MG/1.7ML',
        dosageForm: 'Injection',
        routeOfAdministration: 'Subcutaneous',
        referenceProduct: '',
        referenceProductProperName: 'denosumab',
        referenceProductProprietaryName: 'Xgeva',
        biosimilar: 'Yes',
        interchangeable: 'Yes',
        interchangeableDate: 'March 5, 2024',
        exclusivityExpirationDate: '',
        orphanExclusivity: '',
        pediatricExclusivity: '',
      },
    ];

    const now = new Date().toISOString();
    buildDatabase(
      dbPath,
      { products, patents: [], exclusivity: [] },
      purpleBook,
      {
        version: now.slice(0, 7),
        schemaVersion: SCHEMA_VERSION,
        orangeBookDate: now.split('T')[0],
        purpleBookDate: now.split('T')[0],
        purpleBookStatus: 'ok',
        createdAt: now,
        updatedAt: now,
      }
    );

    const service = new OrangePurpleBookService(dir);
    await service.ensureReady();

    const te = service.getTherapeuticEquivalents('Procardia XL');
    assert.equal(te.teRatedGenerics.length, 1);
    assert.equal(te.teRatedGenerics[0].teCode, 'AB2');
    assert.equal(te.teRatedGenerics[0].strength, '30MG');
    assert.equal(te.otherStrengthTeRatedGenerics?.length, 1);
    assert.equal(te.otherStrengthTeRatedGenerics?.[0].strength, '60MG');
    assert.equal(te.otherTeGroupGenerics?.length, 1);
    assert.equal(te.otherTeGroupGenerics?.[0].teCode, 'AB1');

    // Direct proper-name search matching Prolia + Xgeva must report ambiguity
    const denosumab = service.getBiosimilarInterchangeability('denosumab');
    assert.equal(denosumab.ambiguous, true);
    assert.equal(denosumab.referenceProductFamilies?.length, 2);
    assert.equal(denosumab.interchangeableBiosimilars.length, 0);

    // Specific proprietary reference product resolves cleanly
    const prolia = service.getBiosimilarInterchangeability('Prolia');
    assert.equal(prolia.ambiguous, false);
    assert.equal(prolia.interchangeableBiosimilars.length, 1);
    assert.equal(prolia.interchangeableBiosimilars[0].proprietaryName, 'Jubbonti');

    service.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ActiveRecallsResource surfaces partial and total failures without reporting misleading zero totals', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Partial failure: Class I fails (500), Class II and III succeed
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('Class+I%22') || url.includes('Class%20I%22')) {
        return new Response('Internal Server Error', { status: 500, statusText: 'Internal Server Error' });
      }
      return new Response(
        JSON.stringify({ meta: { results: { total: 4, skip: 0, limit: 10 } }, results: [{ recall_number: 'D-001', status: 'Ongoing' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const resource = new ActiveRecallsResource();
    (resource as any).fdaClient.setRetryAttempts(0);
    const partial = await resource.getContent();
    const partialJson = JSON.parse(partial.text || '{}');
    assert.equal(partialJson.partialFailure, true);
    assert.equal(partialJson.totalOngoingDrugRecalls, null);
    assert.equal(partialJson.classificationSummary.classI.status, 'failed');
    assert.equal(partialJson.classificationSummary.classI.total, null);

    // 2. Total failure: all 3 fail -> returns error payload, never totalOngoingDrugRecalls: 0
    globalThis.fetch = (async () =>
      new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' })) as typeof fetch;

    const failed = await resource.getContent();
    const failedJson = JSON.parse(failed.text || '{}');
    assert.ok(failedJson.error, 'All-failed recall fetch must return an error object');
    assert.equal(failedJson.totalOngoingDrugRecalls, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CurrentShortagesResource accurately flags returned-list truncation when 25 match and 20 are returned', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const fakeResults = Array.from({ length: 25 }, (_, i) => ({
      generic_name: `Drug ${i}`,
      status: 'Current',
      company_name: 'TestCo',
    }));
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ meta: { results: { total: 25, skip: 0, limit: 100 } }, results: fakeResults }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    const resource = new CurrentShortagesResource();
    const content = await resource.getContent();
    const parsed = JSON.parse(content.text || '{}');
    assert.equal(parsed.totalCurrentShortages, 25);
    assert.equal(parsed.sampledCount, 25);
    assert.equal(parsed.returnedCount, 20);
    assert.equal(parsed.isUpstreamSampleTruncated, false);
    assert.equal(parsed.isReturnedListTruncated, true);
    assert.equal(parsed.isTruncated, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('FdaInfoTool rejects unsupported FAERS filters before dispatch and without consuming rate-limit quota', async () => {
  const tool = new FdaInfoTool();
  toolRateLimiter.resetAll();

  const beforeUsed = toolRateLimiter.check('fda_api').used;

  // 1. FAERS filter on Orange Book method
  const obRes = await (tool as any).execute(
    { method: 'search_orange_book', drug_name: 'Lipitor', serious: '1' },
    'req-ob-faers'
  );
  assert.equal(obRes.success, false);
  assert.match(obRes.error?.error || '', /not supported for search_orange_book/i);

  // 2. FAERS filter on label search
  const labelRes = await (tool as any).execute(
    { method: 'lookup_drug', search_type: 'label', search_term: 'doxorubicin', serious: '1' },
    'req-label-faers'
  );
  assert.equal(labelRes.success, false);
  assert.match(labelRes.error?.error || '', /only supported when search_type is "adverse_events"/i);

  const afterUsed = toolRateLimiter.check('fda_api').used;
  assert.equal(afterUsed, beforeUsed, 'Rejected unsupported filters must not consume rate-limit quota');
});

test('Orange Book parses comma-separated multi-TE codes (Synthroid AB1,AB2 vs overlapping and disjoint generics)', async () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'orange-purple-book.db');
    const products: OrangeBookProduct[] = [
      {
        ingredient: 'LEVOTHYROXINE SODIUM',
        dosageForm: 'TABLET',
        route: 'ORAL',
        tradeName: 'SYNTHROID',
        applicant: 'ABBVIE',
        applicantFullName: 'ABBVIE INC',
        strength: '0.025MG',
        applType: 'N',
        applNo: '021402',
        productNo: '001',
        teCode: 'AB1,AB2',
        approvalDate: 'Jul 24, 2002',
        rld: 'Yes',
        rs: 'Yes',
        type: 'RX',
      },
      // Overlapping multi-code generic (shares AB1, AB2) -> teRatedGenerics
      {
        ingredient: 'LEVOTHYROXINE SODIUM',
        dosageForm: 'TABLET',
        route: 'ORAL',
        tradeName: 'LEVOTHYROXINE SODIUM',
        applicant: 'MYLAN',
        applicantFullName: 'MYLAN',
        strength: '0.025MG',
        applType: 'A',
        applNo: '076187',
        productNo: '001',
        teCode: 'AB1,AB2,AB3',
        approvalDate: 'Jun 5, 2002',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
      // Disjoint A-rated generic (AB4) -> otherTeGroupGenerics (NOT teRatedGenerics, NOT nonTeGenerics)
      {
        ingredient: 'LEVOTHYROXINE SODIUM',
        dosageForm: 'TABLET',
        route: 'ORAL',
        tradeName: 'LEVOTHYROXINE SODIUM',
        applicant: 'LUPIN',
        applicantFullName: 'LUPIN',
        strength: '0.025MG',
        applType: 'A',
        applNo: '202500',
        productNo: '001',
        teCode: 'AB4',
        approvalDate: 'Jan 1, 2015',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
      // Non-A-rated generic (BX) -> nonTeGenerics
      {
        ingredient: 'LEVOTHYROXINE SODIUM',
        dosageForm: 'TABLET',
        route: 'ORAL',
        tradeName: 'LEVOTHYROXINE SODIUM',
        applicant: 'OTHER CO',
        applicantFullName: 'OTHER CO',
        strength: '0.025MG',
        applType: 'A',
        applNo: '209999',
        productNo: '001',
        teCode: 'BX',
        approvalDate: 'Jan 1, 2018',
        rld: 'No',
        rs: 'No',
        type: 'RX',
      },
    ];

    const now = new Date().toISOString();
    buildDatabase(
      dbPath,
      { products, patents: [], exclusivity: [] },
      [],
      {
        version: now.slice(0, 7),
        schemaVersion: SCHEMA_VERSION,
        orangeBookDate: now.split('T')[0],
        purpleBookDate: now.split('T')[0],
        purpleBookStatus: 'ok',
        createdAt: now,
        updatedAt: now,
      }
    );

    const service = new OrangePurpleBookService(dir);
    await service.ensureReady();

    const te = service.getTherapeuticEquivalents('Synthroid');
    assert.equal(te.teRatedGenerics.length, 1);
    assert.equal(te.teRatedGenerics[0].teCode, 'AB1,AB2,AB3');
    assert.equal(te.otherTeGroupGenerics?.length, 1);
    assert.equal(te.otherTeGroupGenerics?.[0].teCode, 'AB4');
    assert.equal(te.nonTeGenerics.length, 1);
    assert.equal(te.nonTeGenerics[0].teCode, 'BX');

    service.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TopDrugsByAdverseEventsResource falls back only on 404, propagates window to serious events, and uses inclusive N-day range', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const resource = new TopDrugsByAdverseEventsResource();

    // 1. Inclusive 30-day date math: startDate to endDate spans exactly 29 days difference (30 inclusive days)
    const { startDate, endDate } = (resource as any).calculateDateRange(30);
    const startMs = Date.UTC(Number(startDate.slice(0, 4)), Number(startDate.slice(4, 6)) - 1, Number(startDate.slice(6, 8)));
    const endMs = Date.UTC(Number(endDate.slice(0, 4)), Number(endDate.slice(4, 6)) - 1, Number(endDate.slice(6, 8)));
    assert.equal(Math.round((endMs - startMs) / 86_400_000), 29);

    // 2. 404 on 30d -> widens to 90d and uses the same 90d window for serious reactions
    const requestedUrls: string[] = [];
    let countCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('count=patient.drug.medicinalproduct.exact')) {
        countCalls++;
        if (countCalls === 1) {
          return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 });
        }
        return new Response(
          JSON.stringify({ results: [{ term: 'DOXORUBICIN', count: 120 }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ results: [{ term: 'CARDIOTOXICITY', count: 25 }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const content = await resource.getContent();
    const parsed = JSON.parse(content.text || '{}');
    assert.equal(parsed.windowDays, 90);
    assert.equal(parsed.analysisPeriod, 'Last 90 days');
    assert.equal(parsed.fellBackFrom30Days, true);
    assert.equal(parsed.seriousEventsAnalysis.length, 1);
    // Serious-event request must carry the 90-day range, not the 30-day range
    const range90 = (resource as any).calculateDateRange(90);
    const seriousUrl = requestedUrls.map((u) => decodeURIComponent(u)).find((u) => u.includes('serious:1')) || '';
    assert.ok(
      seriousUrl.includes(`${range90.startDate} TO ${range90.endDate}`) ||
      seriousUrl.includes(`${range90.startDate}+TO+${range90.endDate}`)
    );

    // 3. HTTP 200 with error payload must NOT silently widen window
    let callsOn200Error = 0;
    globalThis.fetch = (async () => {
      callsOn200Error++;
      return new Response(JSON.stringify({ error: { code: 'SERVER_ERROR', message: 'Boom' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const errContent = await resource.getContent();
    const errParsed = JSON.parse(errContent.text || '{}');
    assert.equal(callsOn200Error, 1, 'Must not widen window on HTTP 200 error payload');
    assert.ok(errParsed.error);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
