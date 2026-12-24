/**
 * Response shaping, field/section projection, and byte-budget enforcement
 * Prevents massive OpenFDA payloads (e.g. 1.1M-char drug labels) from overflowing agent context.
 */

import type { FdaDetailLevel, FdaRequestParams, FdaSearchType } from '../types/fda.js';

export const DEFAULT_MAX_BYTES_COMPACT = 100_000;
export const DEFAULT_MAX_BYTES_FULL = 500_000;

const STANDARD_LABEL_SECTIONS = [
  'boxed_warning',
  'indications_and_usage',
  'dosage_and_administration',
  'contraindications',
  'warnings_and_cautions',
  'adverse_reactions'
] as const;

const KNOWN_LABEL_SECTION_KEYS = new Set([
  'boxed_warning',
  'indications_and_usage',
  'dosage_and_administration',
  'dosage_forms_and_strengths',
  'contraindications',
  'warnings_and_cautions',
  'warnings',
  'precautions',
  'adverse_reactions',
  'drug_interactions',
  'use_in_specific_populations',
  'pregnancy',
  'lactation',
  'pediatric_use',
  'geriatric_use',
  'overdosage',
  'description',
  'clinical_pharmacology',
  'mechanism_of_action',
  'pharmacodynamics',
  'pharmacokinetics',
  'nonclinical_toxicology',
  'clinical_studies',
  'how_supplied',
  'storage_and_handling',
  'patient_counseling_information',
  'spl_medguide',
  'recent_major_changes'
]);

function truncateText(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string') {
    return value.length > maxChars ? `${value.slice(0, maxChars)}… [truncated ${value.length - maxChars} chars]` : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? truncateText(item, maxChars) : item));
  }
  return value;
}

function extractDotPath(current: unknown, parts: string[], index: number): unknown {
  if (current === null || current === undefined) return undefined;
  if (index >= parts.length) return current;

  if (Array.isArray(current)) {
    const collected: unknown[] = [];
    for (const item of current) {
      const val = extractDotPath(item, parts, index);
      if (val !== undefined) {
        if (Array.isArray(val)) {
          collected.push(...val);
        } else {
          collected.push(val);
        }
      }
    }
    return collected.length > 0 ? collected : undefined;
  }

  if (typeof current === 'object') {
    return extractDotPath((current as Record<string, unknown>)[parts[index]], parts, index + 1);
  }

  return undefined;
}

function getByDotPath(obj: Record<string, unknown>, dotPath: string): unknown {
  const parts = dotPath.split('.').filter(Boolean);
  return extractDotPath(obj, parts, 0);
}

function projectFields(record: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const trimmed = field.trim();
    if (!trimmed) continue;
    const val = getByDotPath(record, trimmed);
    if (val !== undefined) {
      out[trimmed] = val;
    }
  }
  return out;
}

function extractCoreOpenFda(openfda: Record<string, any> | undefined): Record<string, unknown> | undefined {
  if (!openfda || typeof openfda !== 'object') return undefined;
  const core: Record<string, unknown> = {};
  for (const key of [
    'brand_name',
    'generic_name',
    'manufacturer_name',
    'substance_name',
    'application_number',
    'route',
    'pharm_class_epc',
    'rxcui',
    'unii',
    'spl_set_id'
  ]) {
    if (Array.isArray(openfda[key]) && openfda[key].length > 0) {
      core[key] = openfda[key].slice(0, 5);
    }
  }
  return Object.keys(core).length > 0 ? core : undefined;
}

function getAvailableLabelSections(record: Record<string, any>): string[] {
  return Object.keys(record).filter((k) => KNOWN_LABEL_SECTION_KEYS.has(k) && record[k] !== undefined && record[k] !== null);
}

function shapeLabelRecord(
  record: Record<string, any>,
  detail: FdaDetailLevel,
  sections?: string[]
): Record<string, unknown> {
  const availableSections = getAvailableLabelSections(record);
  const header: Record<string, unknown> = {
    id: record.id ?? null,
    set_id: record.set_id ?? null,
    version: record.version ?? null,
    effective_time: record.effective_time ?? null,
    openfda: extractCoreOpenFda(record.openfda),
    has_boxed_warning: Boolean(record.boxed_warning && record.boxed_warning.length > 0),
    available_sections: availableSections
  };

  // Explicit section selection returns full text for requested sections only
  if (sections && sections.length > 0) {
    const selected: Record<string, unknown> = {};
    for (const sec of sections) {
      const key = sec.trim();
      if (key && record[key] !== undefined) {
        selected[key] = record[key];
      }
    }
    return {
      ...header,
      sections: selected
    };
  }

  if (detail === 'summary') {
    return header;
  }

  // Standard detail: header + bounded excerpts of key clinical sections
  const excerpts: Record<string, unknown> = {};
  for (const sec of STANDARD_LABEL_SECTIONS) {
    if (record[sec] !== undefined) {
      excerpts[sec] = truncateText(record[sec], 1200);
    }
  }
  return {
    ...header,
    sections: excerpts
  };
}

function shapeAdverseEventRecord(record: Record<string, any>, detail: FdaDetailLevel): Record<string, unknown> {
  const patient = record.patient || {};
  const rawDrugs: Array<Record<string, any>> = Array.isArray(patient.drug) ? patient.drug : [];
  const rawReactions: Array<Record<string, any>> = Array.isArray(patient.reaction) ? patient.reaction : [];

  const base: Record<string, unknown> = {
    safetyreportid: record.safetyreportid ?? null,
    receivedate: record.receivedate ?? null,
    serious: record.serious ?? null,
    seriousnessdeath: record.seriousnessdeath ?? null,
    seriousnesshospitalization: record.seriousnesshospitalization ?? null,
    seriousnesslifethreatening: record.seriousnesslifethreatening ?? null,
    occurcountry: record.occurcountry ?? null,
    patient_sex: patient.patientsex ?? null,
    patient_onset_age: patient.patientonsetage ?? null
  };

  if (detail === 'summary') {
    const drugLimit = 5;
    const reactionLimit = 8;
    return {
      ...base,
      drugs: rawDrugs.slice(0, drugLimit).map((d) => ({
        medicinalproduct: d.medicinalproduct ?? null,
        drugcharacterization: d.drugcharacterization ?? null
      })),
      total_drugs: rawDrugs.length,
      drugs_truncated: rawDrugs.length > drugLimit,
      reactions: rawReactions.slice(0, reactionLimit).map((r) => r.reactionmeddrapt).filter(Boolean),
      total_reactions: rawReactions.length,
      reactions_truncated: rawReactions.length > reactionLimit
    };
  }

  const drugLimit = 15;
  const reactionLimit = 20;
  return {
    ...base,
    seriousnessdisabling: record.seriousnessdisabling ?? null,
    seriousnesscongenitalanomali: record.seriousnesscongenitalanomali ?? null,
    seriousnessother: record.seriousnessother ?? null,
    primarysourcecountry: record.primarysourcecountry ?? null,
    reporttype: record.reporttype ?? null,
    patient_weight: patient.patientweight ?? null,
    drugs: rawDrugs.slice(0, drugLimit).map((d) => ({
      medicinalproduct: d.medicinalproduct ?? null,
      drugcharacterization: d.drugcharacterization ?? null,
      drugindication: d.drugindication ?? null,
      drugadministrationroute: d.drugadministrationroute ?? null
    })),
    total_drugs: rawDrugs.length,
    drugs_truncated: rawDrugs.length > drugLimit,
    reactions: rawReactions.slice(0, reactionLimit).map((r) => ({
      reactionmeddrapt: r.reactionmeddrapt ?? null,
      reactionoutcome: r.reactionoutcome ?? null
    })),
    total_reactions: rawReactions.length,
    reactions_truncated: rawReactions.length > reactionLimit
  };
}

function shapeGeneralDrugRecord(record: Record<string, any>, detail: FdaDetailLevel): Record<string, unknown> {
  const products: Array<Record<string, any>> = Array.isArray(record.products) ? record.products : [];
  const submissions: Array<Record<string, any>> = Array.isArray(record.submissions) ? record.submissions : [];

  if (detail === 'summary') {
    const latest = submissions[0];
    return {
      application_number: record.application_number ?? null,
      sponsor_name: record.sponsor_name ?? null,
      brand_names: Array.from(new Set(products.map((p) => p.brand_name).filter(Boolean))).slice(0, 5),
      product_count: products.length,
      submission_count: submissions.length,
      latest_submission: latest
        ? {
            type: latest.submission_type,
            number: latest.submission_number,
            status: latest.submission_status,
            date: latest.submission_status_date
          }
        : null
    };
  }

  return {
    application_number: record.application_number ?? null,
    sponsor_name: record.sponsor_name ?? null,
    openfda: extractCoreOpenFda(record.openfda),
    products: products.slice(0, 20).map((p) => ({
      product_number: p.product_number,
      brand_name: p.brand_name,
      active_ingredients: p.active_ingredients,
      dosage_form: p.dosage_form,
      route: p.route,
      marketing_status: p.marketing_status,
      te_code: p.te_code ?? null,
      reference_drug: p.reference_drug
    })),
    total_products: products.length,
    recent_submissions: submissions.slice(0, 5).map((s) => ({
      submission_type: s.submission_type,
      submission_number: s.submission_number,
      submission_status: s.submission_status,
      submission_status_date: s.submission_status_date,
      review_priority: s.review_priority ?? null
    })),
    total_submissions: submissions.length
  };
}

function shapeRecallRecord(record: Record<string, any>, detail: FdaDetailLevel): Record<string, unknown> {
  const maxChars = detail === 'summary' ? 200 : 600;
  return {
    recall_number: record.recall_number ?? null,
    event_id: record.event_id ?? null,
    classification: record.classification ?? null,
    status: record.status ?? null,
    report_date: record.report_date ?? null,
    recall_initiation_date: record.recall_initiation_date ?? null,
    recalling_firm: record.recalling_firm ?? null,
    product_description: truncateText(record.product_description ?? null, maxChars),
    reason_for_recall: truncateText(record.reason_for_recall ?? null, maxChars),
    ...(detail === 'standard'
      ? {
          distribution_pattern: truncateText(record.distribution_pattern ?? null, 300),
          product_quantity: record.product_quantity ?? null,
          state: record.state ?? null,
          country: record.country ?? null
        }
      : {})
  };
}

function shapeShortageRecord(record: Record<string, any>, detail: FdaDetailLevel): Record<string, unknown> {
  return {
    generic_name: record.generic_name ?? null,
    proprietary_name: record.proprietary_name ?? null,
    status: record.status ?? null,
    company_name: record.company_name ?? null,
    update_date: record.update_date ?? record.change_date ?? null,
    presentation: record.presentation ?? null,
    ...(detail === 'standard'
      ? {
          package_ndc: record.package_ndc ?? null,
          therapeutic_category: record.therapeutic_category ?? null,
          availability: record.availability ?? null,
          resolved_note: record.resolved_note ?? null
        }
      : {})
  };
}

function shapeGenericRecord(record: Record<string, any>, detail: FdaDetailLevel): Record<string, unknown> {
  if (detail === 'standard') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      if (k === 'openfda' && v && typeof v === 'object') {
        out[k] = extractCoreOpenFda(v as Record<string, any>) ?? v;
      } else if (typeof v === 'string' && v.length > 1000) {
        out[k] = truncateText(v, 1000);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  // Summary: scalar fields + top-level identifiers only
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = typeof v === 'string' ? truncateText(v, 250) : v;
    }
  }
  return out;
}

export function shapeSingleRecord(
  record: Record<string, unknown>,
  searchType: FdaSearchType,
  detail: FdaDetailLevel,
  sections?: string[],
  fields?: string[]
): Record<string, unknown> {
  const hasFields = Boolean(fields && fields.length > 0);
  const hasSections = searchType === 'label' && Boolean(sections && sections.length > 0);

  if (hasFields && hasSections) {
    const projected = projectFields(record, fields!);
    const selected: Record<string, unknown> = {};
    for (const sec of sections!) {
      const key = sec.trim();
      if (key && record[key] !== undefined) {
        selected[key] = record[key];
      }
    }
    return {
      ...projected,
      sections: selected
    };
  }

  if (hasFields) {
    return projectFields(record, fields!);
  }
  if (hasSections) {
    return shapeLabelRecord(record, detail, sections);
  }
  if (detail === 'full') {
    return record;
  }

  switch (searchType) {
    case 'label':
      return shapeLabelRecord(record, detail);
    case 'adverse_events':
      return shapeAdverseEventRecord(record, detail);
    case 'general':
      return shapeGeneralDrugRecord(record, detail);
    case 'recalls':
    case 'device_recalls':
      return shapeRecallRecord(record, detail);
    case 'shortages':
      return shapeShortageRecord(record, detail);
    default:
      return shapeGenericRecord(record, detail);
  }
}

export interface ShapedResultsOutput {
  results: Record<string, unknown>[];
  detail: FdaDetailLevel;
  truncatedByByteCap: boolean;
  oversizedFirstRecord: boolean;
  returnedBeforeCap: number;
  returnedAfterCap: number;
  maxBytes: number;
  estimatedBytes: number;
  nextSkip?: number;
}

export function shapeAndCapResults(
  rawResults: unknown[],
  params: FdaRequestParams,
  searchType: FdaSearchType,
  envelopeOverheadBytes = 0
): ShapedResultsOutput {
  const detail: FdaDetailLevel = params.detail ?? 'standard';
  const maxBytes = params.max_bytes ?? (detail === 'full' ? DEFAULT_MAX_BYTES_FULL : DEFAULT_MAX_BYTES_COMPACT);
  const recordBudget = Math.max(0, maxBytes - envelopeOverheadBytes);

  const shaped: Record<string, unknown>[] = params.count
    ? (rawResults as Record<string, unknown>[])
    : rawResults.map((r) =>
        shapeSingleRecord(
          (r && typeof r === 'object' ? r : { value: r }) as Record<string, unknown>,
          searchType,
          detail,
          params.sections,
          params.fields
        )
      );

  // Enforce maxBytes cleanly at record/bucket boundaries against the remaining budget
  const kept: Record<string, unknown>[] = [];
  let runningBytes = 2; // "[]"
  let truncatedByByteCap = false;

  for (const item of shaped) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (kept.length > 0 ? 1 : 0);
    if (runningBytes + itemBytes > recordBudget) {
      truncatedByByteCap = true;
      break;
    }
    kept.push(item);
    runningBytes += itemBytes;
  }

  const oversizedFirstRecord = truncatedByByteCap && kept.length === 0 && shaped.length > 0;
  const skip = params.skip || 0;
  // Only advertise nextSkip when at least 1 record advanced (never emit a non-advancing loop)
  const canAdvance = truncatedByByteCap && !params.count && kept.length > 0;

  return {
    results: kept,
    detail,
    truncatedByByteCap,
    oversizedFirstRecord,
    returnedBeforeCap: shaped.length,
    returnedAfterCap: kept.length,
    maxBytes,
    estimatedBytes: runningBytes + envelopeOverheadBytes,
    ...(canAdvance ? { nextSkip: skip + kept.length } : {})
  };
}
