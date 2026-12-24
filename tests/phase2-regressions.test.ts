import test from 'node:test';
import assert from 'node:assert/strict';

import { CacheService } from '../src/utils/cache.js';
import { shapeAndCapResults } from '../src/utils/response-shaper.js';
import { FdaApiClient, getSharedFdaClient } from '../src/api/client.js';
import { FdaInfoTool } from '../src/tools/fda-info.js';
import { cacheService } from '../src/utils/cache.js';
import { toolRateLimiter } from '../src/utils/rate-limiter.js';

test('CacheService enforces byte bounds with O(1) LRU eviction, skips oversized entries, and respects absolute TTL', async () => {
  const cache = CacheService.getInstance();
  const prevStats = cache.getStats();
  cache.clear();
  cache.setMaxSize(100);
  cache.setMaxBytes(250);
  cache.setMaxEntryBytes(150);

  try {
    // Each 95-byte string fits (2*95=190<=250), 3rd (285>250) triggers LRU eviction of 'k2' after touching 'k1'
    const v95 = 'x'.repeat(95);
    cache.set('k1', v95, 60_000);
    cache.set('k2', v95, 60_000);
    // Touch k1 so k2 becomes least-recently-used
    assert.equal(cache.get('k1'), v95);
    cache.set('k3', v95, 60_000);

    assert.equal(cache.has('k2'), false, 'k2 (LRU) should be evicted by byte budget');
    assert.equal(cache.has('k1'), true, 'k1 (promoted MRU) should remain');
    assert.equal(cache.has('k3'), true, 'k3 (newly inserted) should remain');
    assert.ok(cache.getStats().currentBytes <= 250);

    // Oversized entry (>150 bytes) is skipped without evicting k1 or k3
    cache.set('huge', 'y'.repeat(200), 60_000);
    assert.equal(cache.has('huge'), false);
    assert.equal(cache.has('k1'), true);
    assert.equal(cache.getStats().oversizedSkips, 1);

    // Absolute TTL: hits do not extend TTL forever
    cache.set('short', 'abc', 30);
    assert.equal(cache.get('short'), 'abc');
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(cache.get('short'), undefined, 'Entry must expire after absolute TTL even after hit');
  } finally {
    cache.clear();
    cache.setMaxSize(prevStats.maxSize);
    cache.setMaxBytes(prevStats.maxBytes);
    cache.setMaxEntryBytes(prevStats.maxEntryBytes);
  }
});

test('response-shaper supports summary, standard, sections, fields projection, and hard max_bytes cap', () => {
  const bigLabel = {
    id: 'lbl-1',
    set_id: 'set-1',
    version: '12',
    effective_time: '20250115',
    openfda: { brand_name: ['ADRIAMYCIN'], generic_name: ['DOXORUBICIN HYDROCHLORIDE'] },
    boxed_warning: ['CARDIOMYOPATHY WARNING: ' + 'A'.repeat(2500)],
    indications_and_usage: ['Indicated for acute lymphoblastic leukemia ' + 'B'.repeat(2500)],
    clinical_studies: ['Study 1 details ' + 'C'.repeat(5000)],
  };

  // 1. summary mode omits large sections and lists available_sections
  const summary = shapeAndCapResults([bigLabel], { method: 'lookup_drug', search_type: 'label', detail: 'summary' }, 'label');
  assert.equal(summary.results.length, 1);
  assert.equal(summary.results[0].has_boxed_warning, true);
  assert.deepEqual(summary.results[0].available_sections, ['boxed_warning', 'indications_and_usage', 'clinical_studies']);
  assert.equal(summary.results[0].sections, undefined);

  // 2. sections mode returns full text for requested section only
  const sectionsOnly = shapeAndCapResults(
    [bigLabel],
    { method: 'lookup_drug', search_type: 'label', sections: ['boxed_warning'] },
    'label'
  );
  const secs = sectionsOnly.results[0].sections as Record<string, unknown>;
  assert.deepEqual(Object.keys(secs), ['boxed_warning']);
  assert.equal((secs.boxed_warning as string[])[0], bigLabel.boxed_warning[0]);

  // 3. standard mode is dramatically smaller than full
  const standard = shapeAndCapResults([bigLabel], { method: 'lookup_drug', search_type: 'label', detail: 'standard' }, 'label');
  const full = shapeAndCapResults([bigLabel], { method: 'lookup_drug', search_type: 'label', detail: 'full' }, 'label');
  assert.ok(standard.estimatedBytes < full.estimatedBytes / 2);

  // 4. fields dot-path projection
  const projected = shapeAndCapResults(
    [bigLabel],
    { method: 'lookup_drug', search_type: 'label', fields: ['set_id', 'openfda.brand_name'] },
    'label'
  );
  assert.deepEqual(projected.results[0], { set_id: 'set-1', 'openfda.brand_name': ['ADRIAMYCIN'] });

  // 5. hard max_bytes cap truncates at record boundary and returns nextSkip
  const manyRecords = Array.from({ length: 10 }, (_, i) => ({
    id: `rec-${i}`,
    text: 'Z'.repeat(400),
  }));
  const capped = shapeAndCapResults(
    manyRecords,
    { method: 'lookup_drug', search_type: 'general', detail: 'full', max_bytes: 1200, skip: 5 },
    'general'
  );
  assert.equal(capped.truncatedByByteCap, true);
  assert.ok(capped.results.length >= 1 && capped.results.length < 10);
  assert.ok(capped.estimatedBytes <= 1200);
  assert.equal(capped.nextSkip, 5 + capped.results.length);
});

test('FdaInfoTool caches raw upstream response and reuses it across different detail/sections views', async () => {
  const originalFetch = globalThis.fetch;
  cacheService.clear();
  toolRateLimiter.resetAll();

  let fetchCalls = 0;
  try {
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          meta: { results: { total: 1, skip: 0, limit: 1 } },
          results: [
            {
              id: 'lbl-99',
              set_id: 'set-99',
              boxed_warning: ['BOXED WARNING TEXT'],
              indications_and_usage: ['INDICATION TEXT'],
              openfda: { brand_name: ['TESTDRUG'] },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const tool = new FdaInfoTool(new FdaApiClient({ retryAttempts: 0 }));

    const r1 = await (tool as any).execute(
      { method: 'lookup_drug', search_type: 'label', search_term: 'testdrug', limit: 1, detail: 'summary' },
      'req-v1'
    );
    const r2 = await (tool as any).execute(
      { method: 'lookup_drug', search_type: 'label', search_term: 'testdrug', limit: 1, sections: ['boxed_warning'] },
      'req-v2'
    );

    assert.equal(fetchCalls, 1, 'Second view of same query must hit cache without making a 2nd HTTP call');
    assert.equal(r1.success, true);
    assert.equal(r1.metadata.fromCache, false);
    assert.equal(r2.success, true);
    assert.equal(r2.metadata.fromCache, true);
    assert.equal(r1.data.results[0].sections, undefined);
    assert.deepEqual(r2.data.results[0].sections, { boxed_warning: ['BOXED WARNING TEXT'] });
  } finally {
    globalThis.fetch = originalFetch;
    cacheService.clear();
  }
});

test('FdaApiClient keeps shared fetch alive when 1 of 2 subscribers cancels, aborts when all cancel, and times out stalled body reads', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. 2 subscribers share 1 fetch; cancelling 1 does not abort the 2nd
    let underlyingAborted = false;
    let resolveFetch!: (res: Response) => void;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        underlyingAborted = true;
      });
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const client = new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: true });
    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = client.search({ method: 'lookup_drug', search_type: 'label', search_term: 'shared-drug' }, 's1', { signal: c1.signal });
    const p2 = client.search({ method: 'lookup_drug', search_type: 'label', search_term: 'shared-drug' }, 's2', { signal: c2.signal });

    c1.abort();
    await assert.rejects(p1, /cancelled/i);
    assert.equal(underlyingAborted, false, 'Underlying fetch must stay alive while 2nd subscriber is waiting');

    resolveFetch(
      new Response(JSON.stringify({ meta: { results: { total: 1, skip: 0, limit: 1 } }, results: [{ id: 'ok' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const res2 = await p2;
    assert.equal(res2.results.length, 1);

    // 2. Stalled response body triggers timeout even after headers arrive
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const stalledResponse = {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          }),
      } as unknown as Response;
      return Promise.resolve(stalledResponse);
    }) as typeof fetch;

    const fastTimeoutClient = new FdaApiClient({ timeout: 40, retryAttempts: 0, deduplicationEnabled: false });
    await assert.rejects(
      fastTimeoutClient.search({ method: 'lookup_drug', search_type: 'label', search_term: 'stalled-body' }, 'stall-1'),
      /timeout/i
    );

    // 3. Shared singleton returns the same instance
    assert.strictEqual(getSharedFdaClient(), getSharedFdaClient());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Phase 2 Codex findings: envelope-aware max_bytes, oversized first record, count cap, nested dot-paths, combined fields+sections, AE counts, zero-capacity cache, and immediate re-query after cancel', async () => {
  const originalFetch = globalThis.fetch;

  // 1. Nested arrays dot-path projection (products.active_ingredients.name) + combined fields & sections
  const nestedRecord = {
    application_number: 'NDA050467',
    products: [
      { active_ingredients: [{ name: 'DOXORUBICIN HYDROCHLORIDE' }, { name: 'CITRIC ACID' }] },
      { active_ingredients: [{ name: 'DOXORUBICIN HYDROCHLORIDE' }] },
    ],
    boxed_warning: ['CARDIOTOXICITY WARNING'],
  };
  const nested = shapeAndCapResults(
    [nestedRecord],
    { method: 'lookup_drug', search_type: 'label', fields: ['application_number', 'products.active_ingredients.name'], sections: ['boxed_warning'] },
    'label'
  );
  assert.deepEqual(nested.results[0]['products.active_ingredients.name'], [
    'DOXORUBICIN HYDROCHLORIDE',
    'CITRIC ACID',
    'DOXORUBICIN HYDROCHLORIDE',
  ]);
  assert.deepEqual(nested.results[0].sections, { boxed_warning: ['CARDIOTOXICITY WARNING'] });

  // 2. Compact adverse-event records report total_drugs / drugs_truncated / total_reactions / reactions_truncated
  const bigAe = {
    safetyreportid: '12345',
    patient: {
      drug: Array.from({ length: 8 }, (_, i) => ({ medicinalproduct: `DRUG_${i}`, drugcharacterization: '1' })),
      reaction: Array.from({ length: 12 }, (_, i) => ({ reactionmeddrapt: `REACTION_${i}` })),
    },
  };
  const aeSummary = shapeAndCapResults([bigAe], { method: 'lookup_drug', search_type: 'adverse_events', detail: 'summary' }, 'adverse_events');
  assert.equal(aeSummary.results[0].total_drugs, 8);
  assert.equal(aeSummary.results[0].drugs_truncated, true);
  assert.equal(aeSummary.results[0].total_reactions, 12);
  assert.equal(aeSummary.results[0].reactions_truncated, true);

  // 3. Oversized first record preserves match count, omits non-advancing next_skip, and never says "No drugs found"
  const tool = new FdaInfoTool(new FdaApiClient({ retryAttempts: 0 }));
  const oversized = (tool as any).processApiResponse(
    {
      results: [{ id: 'big-1', text: 'X'.repeat(900) }],
      metadata: { total: 1, skip: 0, limit: 1 },
    },
    { method: 'lookup_drug', search_type: 'general', search_term: 'test', detail: 'full', max_bytes: 1024 }
  );
  assert.equal(oversized.results.length, 0);
  assert.equal(oversized.enhanced_metadata.oversized_first_record, true);
  assert.equal(oversized.enhanced_metadata.next_skip, undefined);
  assert.ok(!String(oversized.summary).startsWith('No drugs found'), `Unexpected summary: ${oversized.summary}`);
  assert.ok(String(oversized.summary).includes('exceeded the max_bytes budget'));

  // 4. Final serialized response including wrapper overhead obeys max_bytes for records AND count buckets
  const countMany = (tool as any).processApiResponse(
    {
      results: Array.from({ length: 80 }, (_, i) => ({ term: `REACTION_TERM_${i}_${'A'.repeat(20)}`, count: 100 - i })),
      metadata: { total: 80, skip: 0, limit: 80 },
    },
    { method: 'lookup_drug', search_type: 'adverse_events', search_term: 'test', count: 'patient.reaction.reactionmeddrapt.exact', max_bytes: 1200 }
  );
  const finalEnvelopeBytes = Buffer.byteLength(
    JSON.stringify({ success: true, data: countMany, metadata: { executionTime: 1, requestId: 'req-1', tool: 'fda_info', timestamp: new Date().toISOString(), mcpSpecVersion: '2025-06-18' } }),
    'utf8'
  );
  assert.equal(countMany.enhanced_metadata.truncated_by_byte_cap, true);
  assert.ok(finalEnvelopeBytes <= 1200, `Expected final serialized count response <= 1200 bytes, got ${finalEnvelopeBytes}`);

  // 5. Zero cache capacity & zero TTL do not retain entries
  const cache = CacheService.getInstance();
  const prev = cache.getStats();
  cache.clear();
  try {
    cache.setMaxSize(0);
    cache.set('k', 'v', 60_000);
    assert.equal(cache.getStats().size, 0);
    cache.setMaxSize(10);
    cache.set('zero-ttl', 'v', 0);
    assert.equal(cache.get('zero-ttl'), undefined);
  } finally {
    cache.clear();
    cache.setMaxSize(prev.maxSize);
  }

  // 6. Cancelling sole subscriber and immediately issuing identical search starts a fresh fetch (never inherits cancellation)
  try {
    let fetchCount = 0;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount++;
      const currentCall = fetchCount;
      if (currentCall === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ meta: { results: { total: 1, skip: 0, limit: 1 } }, results: [{ id: 'fresh-ok' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
    }) as typeof fetch;

    const client = new FdaApiClient({ retryAttempts: 0, deduplicationEnabled: true });
    const ac1 = new AbortController();
    const p1 = client.search({ method: 'lookup_drug', search_type: 'label', search_term: 'reissue-drug' }, 'r1', { signal: ac1.signal });
    ac1.abort();
    // Immediately reissue identical query synchronously after aborting sole subscriber
    const p2 = client.search({ method: 'lookup_drug', search_type: 'label', search_term: 'reissue-drug' }, 'r2');

    await assert.rejects(p1, /cancelled/i);
    const res2 = await p2;
    assert.equal(fetchCount, 2, 'Second call must start a fresh fetch instead of joining cancelled entry');
    assert.equal(res2.results.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('FdaInfoTool.safeExecute enforces max_bytes: 1024 on actual MCP text for both label and count responses', async () => {
  const originalFetch = globalThis.fetch;
  cacheService.clear();
  toolRateLimiter.resetAll();

  try {
    // 1. Label response at minimum max_bytes: 1024
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          meta: { results: { total: 1, skip: 0, limit: 1 } },
          results: [{ id: 'l1', set_id: 's1', openfda: { brand_name: ['TEST'] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    const tool = new FdaInfoTool(new FdaApiClient({ retryAttempts: 0 }));
    const labelRes = await (tool as any).safeExecute({
      method: 'lookup_drug',
      search_type: 'label',
      search_term: 'test',
      detail: 'summary',
      max_bytes: 1024,
    });
    const labelText = (labelRes.content as Array<{ text: string }>)[0].text;
    assert.ok(
      Buffer.byteLength(labelText, 'utf8') <= 1024,
      `Expected safeExecute label MCP text <= 1024 bytes, got ${Buffer.byteLength(labelText, 'utf8')}`
    );

    // 2. Count response at minimum max_bytes: 1024 with oversized bucket -> count-specific summary & <= 1024 bytes
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          meta: { results: { total: 1, skip: 0, limit: 1 } },
          results: [{ term: 'X'.repeat(900), count: 42 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    const countRes = await (tool as any).safeExecute({
      method: 'lookup_drug',
      search_type: 'adverse_events',
      search_term: 'doxorubicin',
      count: 'patient.reaction.reactionmeddrapt.exact',
      max_bytes: 1024,
    });
    const countText = (countRes.content as Array<{ text: string }>)[0].text;
    const countJson = JSON.parse(countText);
    assert.ok(
      Buffer.byteLength(countText, 'utf8') <= 1024,
      `Expected safeExecute count MCP text <= 1024 bytes, got ${Buffer.byteLength(countText, 'utf8')}`
    );
    assert.ok(
      String(countJson.data.summary).includes('count buckets'),
      `Expected count-specific summary, got: ${countJson.data.summary}`
    );
    assert.ok(!String(countJson.data.summary).includes('drugs'));

    // 3. 60-char brand name & 200-char multibyte search_term still obey max_bytes: 1024
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          meta: { results: { total: 1, skip: 0, limit: 1 } },
          results: [{ id: 'l2', set_id: 's2', openfda: { brand_name: ['B'.repeat(60)] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    const longBrandRes = await (tool as any).safeExecute({
      method: 'lookup_drug',
      search_type: 'label',
      search_term: 'test60',
      detail: 'summary',
      max_bytes: 1024,
    });
    const longBrandText = (longBrandRes.content as Array<{ text: string }>)[0].text;
    assert.ok(Buffer.byteLength(longBrandText, 'utf8') <= 1024, `60-char brand exceeded 1024: ${Buffer.byteLength(longBrandText, 'utf8')}`);

    const multibyteRes = await (tool as any).safeExecute({
      method: 'lookup_drug',
      search_type: 'label',
      search_term: '薬'.repeat(200),
      detail: 'summary',
      max_bytes: 1024,
    });
    const multibyteText = (multibyteRes.content as Array<{ text: string }>)[0].text;
    assert.ok(Buffer.byteLength(multibyteText, 'utf8') <= 1024, `Multibyte search_term exceeded 1024: ${Buffer.byteLength(multibyteText, 'utf8')}`);
  } finally {
    globalThis.fetch = originalFetch;
    cacheService.clear();
  }
});
