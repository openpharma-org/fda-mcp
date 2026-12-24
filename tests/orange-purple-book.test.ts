import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  OrangePurpleBookService,
  sanitizeFtsQuery,
  normalizeApplicationNumber,
} from '../src/services/orange-purple-book/index.js';
import { buildDatabase, SCHEMA_VERSION } from '../src/services/orange-purple-book/database-builder.js';
import { parsePurpleBookCsvText } from '../src/services/orange-purple-book/purple-book-parser.js';
import { extractPurpleBookCsvUrls } from '../src/services/orange-purple-book/downloader.js';
import { McpFdaRequestParamsSchema } from '../src/types/mcp-schemas.js';
import { FdaApiClient } from '../src/api/client.js';
import type {
  OrangeBookProduct,
  OrangeBookPatent,
  OrangeBookExclusivity,
  PurpleBookBiologic,
  DatabaseMetadata,
} from '../src/types/orange-purple-book/index.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fda-mcp-test-'));
}

function makeFixtureData(): {
  orangeBook: {
    products: OrangeBookProduct[];
    patents: OrangeBookPatent[];
    exclusivity: OrangeBookExclusivity[];
  };
  purpleBook: PurpleBookBiologic[];
  metadata: DatabaseMetadata;
} {
  const products: OrangeBookProduct[] = [
    {
      ingredient: 'FLUOROURACIL',
      dosageForm: 'INJECTABLE',
      route: 'INJECTION',
      tradeName: '5-FLUOROURACIL',
      applicant: 'TEST PHARMA',
      applicantFullName: 'TEST PHARMA INC',
      strength: '50MG/ML',
      applType: 'N',
      applNo: '021500',
      productNo: '001',
      teCode: '',
      approvalDate: 'Jan 10, 2015',
      rld: 'Yes',
      rs: 'Yes',
      type: 'RX',
    },
    {
      ingredient: 'FLUOROURACIL',
      dosageForm: 'INJECTABLE',
      route: 'INJECTION',
      tradeName: '5-FLUOROURACIL',
      applicant: 'GENERIC CO',
      applicantFullName: 'GENERIC CO LLC',
      strength: '50MG/ML',
      applType: 'A',
      applNo: '075123',
      productNo: '001',
      teCode: 'AB',
      approvalDate: 'Mar 12, 2020',
      rld: 'No',
      rs: 'No',
      type: 'RX',
    },
    {
      ingredient: 'ATORVASTATIN CALCIUM',
      dosageForm: 'TABLET',
      route: 'ORAL',
      tradeName: 'LIPITOR',
      applicant: 'PFIZER',
      applicantFullName: 'PFIZER INC',
      strength: '20MG',
      applType: 'N',
      applNo: '020702',
      productNo: '002',
      teCode: '',
      approvalDate: 'Dec 17, 1996',
      rld: 'Yes',
      rs: 'Yes',
      type: 'RX',
    },
    {
      ingredient: 'ATORVASTATIN CALCIUM',
      dosageForm: 'TABLET',
      route: 'ORAL',
      tradeName: 'ATORVASTATIN CALCIUM',
      applicant: 'TEVA',
      applicantFullName: 'TEVA PHARMACEUTICALS',
      strength: '20MG',
      applType: 'A',
      applNo: '091111',
      productNo: '001',
      teCode: 'AB',
      approvalDate: 'Nov 30, 2011',
      rld: 'No',
      rs: 'No',
      type: 'RX',
    },
  ];

  // Deliberately choose relative future dates where alphabetical order ("Sep 1, Y+3") > ("Jan 1, Y+8")
  const y = new Date().getFullYear();
  const patents: OrangeBookPatent[] = [
    {
      applType: 'N',
      applNo: '021500',
      productNo: '001',
      patentNo: '10000001',
      patentExpireDate: `Sep 1, ${y + 3}`,
      drugSubstanceFlag: 'Y',
      drugProductFlag: '',
      patentUseCode: 'U-100',
      delistFlag: '',
      submissionDate: 'Jan 1, 2020',
    },
    {
      applType: 'N',
      applNo: '021500',
      productNo: '001',
      patentNo: '10000002',
      patentExpireDate: `Jan 1, ${y + 8}`,
      drugSubstanceFlag: '',
      drugProductFlag: 'Y',
      patentUseCode: 'U-200',
      delistFlag: '',
      submissionDate: 'Jan 1, 2021',
    },
  ];

  const exclusivity: OrangeBookExclusivity[] = [
    {
      applType: 'N',
      applNo: '021500',
      productNo: '001',
      exclusivityCode: 'NCE',
      exclusivityDate: `Aug 15, ${y + 2}`,
    },
    {
      applType: 'N',
      applNo: '021500',
      productNo: '001',
      exclusivityCode: 'ODE',
      exclusivityDate: `Feb 1, ${y + 9}`,
    },
  ];

  const purpleBook: PurpleBookBiologic[] = [
    {
      blaNumber: '125057',
      productNumber: '001',
      productPresentation: 'Prefilled Syringe',
      licenseType: '351(a)',
      properName: 'adalimumab',
      proprietaryName: 'Humira',
      dateOfLicensure: 'December 31, 2002',
      licensureStatus: 'Licensed',
      marketingStatus: 'Rx',
      applicant: 'AbbVie Inc.',
      applicantFullName: 'AbbVie Inc.',
      strength: '40MG/0.8ML',
      dosageForm: 'Injection',
      routeOfAdministration: 'Subcutaneous',
      referenceProduct: '',
      referenceProductProperName: '',
      referenceProductProprietaryName: '',
      biosimilar: 'No',
      interchangeable: 'No',
      interchangeableDate: '',
      exclusivityExpirationDate: '',
      orphanExclusivity: '',
      pediatricExclusivity: '',
    },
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
      blaNumber: '761118',
      productNumber: '002',
      productPresentation: 'Prefilled Syringe',
      licenseType: '351(k) Interchangeable',
      properName: 'adalimumab-afzb',
      proprietaryName: 'Abrilada',
      dateOfLicensure: 'November 15, 2019',
      licensureStatus: 'Licensed',
      marketingStatus: 'Rx',
      applicant: 'Pfizer Inc.',
      applicantFullName: 'Pfizer Inc.',
      strength: '20MG/0.4ML',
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
  ];

  const now = new Date().toISOString();
  return {
    orangeBook: { products, patents, exclusivity },
    purpleBook,
    metadata: {
      version: now.slice(0, 7),
      schemaVersion: SCHEMA_VERSION,
      orangeBookDate: now.split('T')[0],
      purpleBookDate: now.split('T')[0],
      purpleBookStatus: 'ok',
      createdAt: now,
      updatedAt: now,
    },
  };
}

test('sanitizeFtsQuery quotes hyphenated drug names safely', () => {
  assert.equal(sanitizeFtsQuery('5-fluorouracil'), '"5-fluorouracil"');
  assert.equal(sanitizeFtsQuery('T-DM1 RC-220'), '"T-DM1" "RC-220"');
  assert.equal(sanitizeFtsQuery('  '), '');
});

test('normalizeApplicationNumber handles unpadded and prefixed NDA/ANDA numbers', () => {
  assert.deepEqual(normalizeApplicationNumber('21500'), { applNo: '021500', applType: undefined });
  assert.deepEqual(normalizeApplicationNumber('NDA021500'), { applNo: '021500', applType: 'N' });
  assert.deepEqual(normalizeApplicationNumber('NDA 21500'), { applNo: '021500', applType: 'N' });
  assert.deepEqual(normalizeApplicationNumber('ANDA75123'), { applNo: '075123', applType: 'A' });
});

test('extractPurpleBookCsvUrls sorts chronologically newest-first', () => {
  const html = `
    <a href="https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2025/purplebook-search-December-data-download.csv">Dec 2025</a>
    <a href="https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2026/purplebook-search-May-data-download.csv">May 2026</a>
    <a href="https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2026/purplebook-search-November-data-download.csv">Nov 2026</a>
    <a href="https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2026/purplebook-search-january-data-download.csv">Jan 2026</a>
  `;
  const urls = extractPurpleBookCsvUrls(html);
  assert.equal(urls[0], 'https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2026/purplebook-search-November-data-download.csv');
  assert.equal(urls[1], 'https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2026/purplebook-search-May-data-download.csv');
  assert.equal(urls[2], 'https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2026/purplebook-search-january-data-download.csv');
  assert.equal(urls[3], 'https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/2025/purplebook-search-December-data-download.csv');
});

test('parsePurpleBookCsvText selects final header, preserves duplicate BLAs, and derives interchangeability', () => {
  const csv = [
    '\uFEFFPurple Book Monthly Historical Data Changes Report - November 2026,,,,,,',
    'N/R/U,Applicant,BLA Number,Proprietary Name,Proper Name,License Type,Strength,Dosage Form,Route of Administration,Product Presentation,Marketing Status,Licensure,Approval Date,Inter. Approval Date,Ref. Product Proper Name,Ref. Product Proprietary Name,Product Number,Date of First Licensure,Exclusivity Expiration Date,First Interchangeable Exclusivity Exp. Date,Orphan Exclusivity Exp. Date',
    'U,OldCorp,999999,MonthlyOnly,old-name,351(a),10MG,Injection,IV,Vial,Rx,Licensed,Jan 1 2020,,N/A,N/A,001,,,,',
    ',,,,,,,,,,,,,,,,,,,,',
    'Purple Book Database,,,,,,',
    'N/R/U,Applicant,BLA Number,Proprietary Name,Proper Name,License Type,Strength,Dosage Form,Route of Administration,Product Presentation,Marketing Status,Licensure,Approval Date,Inter. Approval Date,Ref. Product Proper Name,Ref. Product Proprietary Name,Product Number,Date of First Licensure,Exclusivity Expiration Date,First Interchangeable Exclusivity Exp. Date,Orphan Exclusivity Exp. Date',
    ',AbbVie Inc.,125057,Humira,adalimumab,351(a),40MG/0.8ML,Injection,Subcutaneous,Syringe,Rx,Licensed,"December 31, 2002",,N/A,N/A,001,,,,',
    ',Pfizer Inc.,761118,Abrilada,adalimumab-afzb,351(k) Interchangeable,40MG/0.8ML,Injection,Subcutaneous,Autoinjector,Rx,Licensed,"November 15, 2019","October 4, 2023",adalimumab,Humira,001,,,,',
    ',Pfizer Inc.,761118,Abrilada,adalimumab-afzb,351(k) Interchangeable,20MG/0.4ML,Injection,Subcutaneous,Syringe,Rx,Licensed,"November 15, 2019","October 4, 2023",adalimumab,Humira,002,,,,',
  ].join('\n');

  const rows = parsePurpleBookCsvText(csv);
  assert.equal(rows.length, 3, 'Should ignore top changes section and preserve both Abrilada strengths');
  assert.ok(!rows.some((r) => r.proprietaryName === 'MonthlyOnly'));
  const abriladas = rows.filter((r) => r.blaNumber === '761118');
  assert.equal(abriladas.length, 2);
  assert.equal(abriladas[0].biosimilar, 'Yes');
  assert.equal(abriladas[0].interchangeable, 'Yes');
  assert.equal(abriladas[0].interchangeableDate, 'October 4, 2023');
  assert.equal(abriladas[0].referenceProductProprietaryName, 'Humira');

  assert.throws(() => parsePurpleBookCsvText('foo,bar\n1,2\n'), /missing expected header/i);
});

test('DB rebuild is atomic without row duplication, FTS5 handles hyphens, LOE sorts chronologically, and Humira finds Abrilada', async () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'orange-purple-book.db');
    const fixture = makeFixtureData();

    // Build twice to confirm no row duplication
    buildDatabase(dbPath, fixture.orangeBook, fixture.purpleBook, fixture.metadata);
    buildDatabase(dbPath, fixture.orangeBook, fixture.purpleBook, fixture.metadata);

    const service = new OrangePurpleBookService(dir);
    await service.ensureReady();

    // Hyphenated FTS5 query
    const ob = service.searchOrangeBook('5-fluorouracil', true);
    assert.equal(ob.brandProducts.length, 1);
    assert.equal(ob.genericProducts.length, 1);

    // Unpadded NDA number + zero duplication
    const pe = service.getPatentExclusivity('21500');
    assert.equal(pe.patents.length, 2);
    assert.equal(pe.exclusivity.length, 2);

    // Patent cliff chronological sorting + latest exclusivity + yearsAhead window
    const y = new Date().getFullYear();
    const cliff = service.analyzePatentCliff('5-fluorouracil', 5);
    assert.equal(cliff.patentCliffAnalysis.nextExpiration, `Sep 1, ${y + 3}`);
    assert.equal(cliff.patentCliffAnalysis.allPatentsExpire, `Jan 1, ${y + 8}`);
    assert.equal(cliff.patentCliffAnalysis.exclusivityExpires, `Feb 1, ${y + 9}`);
    assert.equal(cliff.patentCliffAnalysis.genericEntryEstimate, `Feb 1, ${y + 9}`);
    assert.equal(cliff.patents.length, 1, 'Only y+3 patent is within 5 years');
    assert.equal(cliff.exclusivity.length, 1, 'Only y+2 exclusivity is within 5 years');

    // M3: Brand-name lookup finds AB-rated generics by active ingredient
    const te = service.getTherapeuticEquivalents('Lipitor');
    assert.equal(te.referenceListedDrug?.tradeName, 'LIPITOR');
    assert.equal(te.teRatedGenerics.length, 1);
    assert.equal(te.teRatedGenerics[0].tradeName, 'ATORVASTATIN CALCIUM');

    // M4: External DB swap is detected via inode/mtime and reopened
    buildDatabase(dbPath, fixture.orangeBook, fixture.purpleBook, {
      ...fixture.metadata,
      version: '2099-01',
    });
    await service.ensureReady();
    assert.equal(service.getMetadata()?.version, '2099-01');

    // Purple Book: searching Humira returns both Abrilada presentations as interchangeable
    const pb = service.getBiosimilarInterchangeability('Humira');
    assert.equal(pb.referenceProduct, 'Humira');
    assert.equal(pb.interchangeableBiosimilars.length, 2);
    assert.equal(pb.similarButNotInterchangeable.length, 0);

    service.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Purple Book unavailable status raises explicit error instead of silent empty results', async () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'orange-purple-book.db');
    const fixture = makeFixtureData();
    buildDatabase(dbPath, fixture.orangeBook, [], {
      ...fixture.metadata,
      purpleBookDate: '',
      purpleBookStatus: 'unavailable',
    });

    const service = new OrangePurpleBookService(dir);
    await service.ensureReady();
    assert.throws(() => service.searchPurpleBook('Humira'), /currently unavailable/i);
    service.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('McpFdaRequestParamsSchema validates method-specific required fields without forcing search_term', () => {
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({ method: 'get_patent_exclusivity', nda_number: '21500' }).success,
    true
  );
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({ method: 'search_orange_book', drug_name: 'Lipitor' }).success,
    true
  );
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({ method: 'get_biosimilar_interchangeability', reference_product: 'Humira' }).success,
    true
  );
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({ method: 'lookup_drug' }).success,
    false
  );
  assert.equal(
    McpFdaRequestParamsSchema.safeParse({ method: 'search_orange_book' }).success,
    false
  );
});

test('built MCP stdio server publishes full fda_info parameter schema and executes Orange/Purple Book calls', async () => {
  const buildEntry = path.resolve(process.cwd(), 'build/index.js');
  assert.ok(fs.existsSync(buildEntry), 'build/index.js must exist before running stdio test');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [buildEntry],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'fda-mcp-test', version: '1.0.0' });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const fdaInfo = tools.find((t) => t.name === 'fda_info');
    assert.ok(fdaInfo, 'fda_info tool must be listed');
    const props = Object.keys((fdaInfo.inputSchema as any)?.properties || {});
    assert.ok(props.length >= 50, `Expected full fda_info schema (>50 props), got ${props.length}`);
    assert.ok(props.includes('method') && props.includes('drug_name') && props.includes('nda_number'));

    // Valid call without search_term (drug_name only)
    const teRes = await client.callTool({
      name: 'fda_info',
      arguments: { method: 'get_therapeutic_equivalents', drug_name: 'Lipitor' },
    });
    assert.ok(!teRes.isError, `Expected valid Lipitor TE call to succeed: ${JSON.stringify(teRes)}`);
    const text = (teRes.content as Array<{ text?: string }>)[0]?.text || '';
    const parsed = JSON.parse(text);
    const payload = parsed.data ?? parsed;
    assert.ok(payload.teRatedGenerics?.length > 0, `Expected AB-rated generics for Lipitor, got ${JSON.stringify(parsed).slice(0, 300)}`);

    // Invalid call (missing required param) returns structured error
    const badRes = await client.callTool({
      name: 'fda_info',
      arguments: { method: 'get_patent_exclusivity' },
    });
    assert.ok(badRes.isError || JSON.stringify(badRes).includes('nda_number'), 'Missing nda_number should fail cleanly');
  } finally {
    await client.close();
  }
});

test('FdaApiClient combines search clauses with AND, honors skip, and deduplicates with full params', () => {
  const client = new FdaApiClient({ retryAttempts: 0 });
  const qp = (client as any).buildQueryParams({
    method: 'lookup_drug',
    search_term: 'doxorubicin',
    search_type: 'label',
    pharm_class: 'Anthracycline',
    field_exists: 'boxed_warning',
    limit: 5,
    skip: 10,
  }) as URLSearchParams;

  assert.equal(qp.getAll('search').length, 1, 'Must emit a single search parameter');
  const search = qp.get('search') || '';
  assert.ok(search.includes(' AND openfda.pharm_class_epc:"Anthracycline"'));
  assert.ok(search.includes(' AND _exists_:boxed_warning'));
  assert.ok(!search.includes('+AND+'), 'Must not embed literal +AND+ before URL encoding');
  assert.equal(qp.get('skip'), '10');
  assert.equal(qp.get('limit'), '5');

  const k1 = (client as any).generateRequestKey({ method: 'lookup_drug', search_term: 'doxorubicin', skip: 0 });
  const k2 = (client as any).generateRequestKey({ method: 'lookup_drug', search_term: 'doxorubicin', skip: 10 });
  assert.notEqual(k1, k2, 'Deduplication keys must distinguish skip/filter params');
});
