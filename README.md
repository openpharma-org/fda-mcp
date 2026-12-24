# Unofficial FDA MCP Server

This Model Context Protocol (MCP) server connects AI clients to the FDA openFDA API, the FDA Orange Book, and the FDA Purple Book. You can use it to look up drug identities, read and compare prescribing labels, run FAERS adverse-event analyses, check drug approvals and FDA review documents, monitor ongoing recalls and shortages, and query local patent, exclusivity, and biosimilar records.

## Requirements

- Node.js `^22.13.0` or `>=24.0.0` (the server uses Node's built-in `node:sqlite` module, so no native C++ build is required).
- Optional: set `FDA_API_KEY` in the environment to raise your openFDA rate limit.

## Setup

Install dependencies and compile the TypeScript source before you connect an MCP client:

```bash
npm install
npm run build
```

Add the compiled server to your MCP client configuration (add `"FDA_API_KEY"` inside `"env"` only if you have an openFDA API key; omit it otherwise so that no placeholder credential is sent):

```json
{
  "mcpServers": {
    "fda-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/fda-mcp/build/index.js"],
      "env": {}
    }
  }
}
```

## Available Tools

All six tools are read-only (`readOnlyHint: true`) and return compact JSON with execution metadata. The five focused research tools also include a structured `provenance` block.

| Tool | Purpose |
| --- | --- |
| `resolve_drug` | Resolve a brand name, generic name, active ingredient, NDA/ANDA/BLA number, UNII, or RxCUI into a canonical identity record with lookup hints for ChEMBL, Open Targets, ClinicalTrials.gov, and PubMed. |
| `get_label_sections` | Retrieve specific sections of an FDA drug label (for example, `boxed_warning`, `indications_and_usage`, `dosage_and_administration`, `adverse_reactions`, and `clinical_studies`) with SPL `set_id`, `version`, and `effective_date`. |
| `compare_labels` | Compare selected FDA drug label sections across 2 to 5 drugs side by side. |
| `summarise_adverse_events` | Build a FAERS safety cohort summary (total reports, serious outcomes, and top MedDRA Preferred Terms), an optional comparator cohort, and a 2x2 disproportionality table (ROR and PRR with 95% confidence intervals). |
| `get_approval_history` | Retrieve Drugs@FDA final original approvals (`AP`), tentative approvals (`TA`), review priority, supplements, and FDA review document links (distinguishing PDF files from review index webpages). |
| `fda_info` | Unified tool that supports all openFDA drug and device endpoints, Orange Book patent and therapeutic-equivalence queries, and Purple Book biosimilar queries. |

---

### `resolve_drug`

Use `resolve_drug` to establish a drug's identifiers before you query other databases. The resolver ranks individual products before it aggregates fields, so single-ingredient exact matches take precedence over combination products. Combination or secondary matches appear in `other_matched_products`.

```json
{
  "query": "pembrolizumab",
  "include_orange_purple_book": true
}
```

### `get_label_sections` and `compare_labels`

Full FDA drug labels often exceed 100,000 characters. Use `get_label_sections` to retrieve only the sections that you need, or use `compare_labels` to compare 2 to 5 drugs across the same sections.

```json
{
  "drug_name": "Doxil",
  "sections": ["boxed_warning", "indications_and_usage", "dosage_and_administration"],
  "max_chars_per_section": 4000,
  "limit": 1
}
```

```json
{
  "drugs": ["Doxil", "Adriamycin"],
  "sections": ["boxed_warning", "indications_and_usage", "adverse_reactions"],
  "max_chars_per_section": 2000
}
```

### `summarise_adverse_events`

Use `summarise_adverse_events` to obtain reproducible FAERS report counts and 2x2 disproportionality statistics (Reporting Odds Ratio and Proportional Reporting Ratio with Woolf 95% confidence intervals). Each drug's ROR and PRR are calculated against the FAERS background population. When you pass `comparator_drug`, the tool returns a second independent cohort against the same FAERS background rather than a direct head-to-head ratio.

```json
{
  "drug_name": "doxorubicin",
  "comparator_drug": "epirubicin",
  "reaction": "Cardiotoxicity",
  "serious_only": false,
  "receivedate": "[20200101 TO 20251231]",
  "top_reactions_limit": 15
}
```

**FAERS limitations:**
- FAERS is a spontaneous reporting system that combines mandatory manufacturer reports with voluntary reports from healthcare professionals and consumers; counts measure reporting volume rather than clinical incidence.
- Cohorts include all reports that mention the drug in any role (suspect, concomitant, or interacting) because the openFDA search API flattens `patient.drug` arrays and cannot bind `drugcharacterization` to a single drug entry.
- ROR and PRR measure disproportionality within FAERS and do not establish causality.

### `get_approval_history`

Use `get_approval_history` with either `drug_name` or `application_number` to inspect Drugs@FDA approval timelines and FDA review documents. Final original approvals (`status: "AP"`) appear in `original_approvals`, whereas tentative approvals (`status: "TA"`) appear in `other_original_submissions`. Original-submission review documents appear before supplement documents.

```json
{
  "application_number": "NDA205552",
  "include_supplements": true,
  "limit": 5
}
```

### `fda_info`

Use `fda_info` for direct openFDA queries across drugs and devices, or for local Orange Book and Purple Book queries.

#### Methods

| Method | Data source | Required input |
| --- | --- | --- |
| `lookup_drug` | openFDA (`general`, `label`, `adverse_events`, `recalls`, `shortages`, `substance`) | `search_term` |
| `lookup_device` | openFDA (`device_registration`, `device_pma`, `device_510k`, `device_udi`, `device_recalls`, `device_adverse_events`, `device_classification`) | `search_term` |
| `search_orange_book` | Local SQLite Orange Book | `drug_name` or `search_term` |
| `get_therapeutic_equivalents` | Local SQLite Orange Book | `drug_name` or `search_term` |
| `get_patent_exclusivity` | Local SQLite Orange Book | `nda_number` or `search_term` |
| `analyze_patent_cliff` | Local SQLite Orange Book | `drug_name` or `search_term` |
| `search_purple_book` | Local SQLite Purple Book | `drug_name` or `search_term` |
| `get_biosimilar_interchangeability` | Local SQLite Purple Book | `reference_product`, `drug_name`, or `search_term` |

#### Response Size Controls on `fda_info`

Every `lookup_drug` and `lookup_device` call supports four response-shaping parameters:

- `detail`: `"summary"`, `"standard"` (default), or `"full"`.
- `sections`: array of label section names for `search_type: "label"`.
- `fields`: array of dot-paths to project from each record (supports nested arrays such as `products.active_ingredients.name`).
- `max_bytes`: hard byte limit on the serialized JSON text payload (`1024` to `2000000`; defaults to `100000` for compact modes and `500000` for `"full"`).

If the byte cap trims records on a non-count search and at least one record fits, the response includes `truncated_by_byte_cap: true` and `next_skip` so that you can paginate without repeating records. Count aggregations and oversized first records omit `next_skip`. If the first matching record exceeds `max_bytes`, the response preserves the total match count and instructs you to narrow `detail`, `sections`, or `fields`, or to raise `max_bytes`.

#### FAERS Filters on `fda_info`

When `search_type` is `"adverse_events"`, `fda_info` compiles structured filter parameters into the openFDA `search` expression. Supported filters include `receivedate`, `transmissiondate`, `receiptdate`, `patient_sex`, `patient_age_group`, `patient_onset_age`, `patient_weight`, `serious`, `seriousness_death`, `seriousness_hospitalization`, `seriousness_life_threatening`, `seriousness_disabling`, `seriousness_congenital_anomali`, `seriousness_other`, `drug_medicinal_product`, `drug_characterization`, `drug_indication`, `drug_administration_route`, `drug_start_date`, `drug_end_date`, `openfda_brand_name`, `openfda_generic_name`, `openfda_manufacturer_name`, `openfda_pharm_class_epc`, `openfda_pharm_class_moa`, `openfda_pharm_class_pe`, `openfda_pharm_class_cs`, `reaction_meddra_pt`, `reaction_outcome`, `occur_country`, `primary_source_country`, `safety_report_id`, `report_type`, `company_numb`, and `fulfill_expedite_criteria`.

If you pass an adverse-event filter to another `search_type` or to an Orange/Purple Book method, the server rejects the request with a validation error instead of silently ignoring the filter.

## OpenFDA Query Syntax

Use standard spaces around `AND`, `OR`, and `TO` in `search_term`. Do not write `+AND+`, `+OR+`, or `+TO+`, because the server URL-encodes the `search` parameter automatically. Enclose multi-word phrases in double quotes so that openFDA matches the full phrase.

**Exact multi-word drug search:**
```json
{
  "method": "lookup_drug",
  "search_term": "patient.drug.medicinalproduct:\"trastuzumab deruxtecan\"",
  "search_type": "adverse_events",
  "serious": "1",
  "limit": 10
}
```

**Boolean query:**
```json
{
  "method": "lookup_drug",
  "search_term": "openfda.generic_name:\"ibuprofen\" AND products.dosage_form:\"TABLET\"",
  "search_type": "general",
  "detail": "summary"
}
```

**Count aggregation (use `.exact` on text fields):**
```json
{
  "method": "lookup_drug",
  "search_term": "doxorubicin",
  "search_type": "adverse_events",
  "count": "patient.reaction.reactionmeddrapt.exact",
  "limit": 10
}
```

## Orange Book and Purple Book Behavior

The server downloads the official FDA Orange Book ZIP archive and the monthly FDA Purple Book CSV file on first local query, builds a local SQLite database (`data/orange-purple-book.db`) atomically, and refreshes the database after 30 days.

- **Therapeutic equivalence (`get_therapeutic_equivalents`):** Selects the matching Reference Listed Drug (RLD) when available, or falls back to another matching brand or ingredient search. When dosage form, route, strength, and numbered TE codes are present, it matches ANDA generics against those fields and separates other strengths (`otherStrengthTeRatedGenerics`), incompatible numbered TE groups (`otherTeGroupGenerics`), non-A-rated rows (`nonTeGenerics`), and other formulations (`otherFormulationGenerics`). When reference form, route, or strength fields are missing, matching falls back to the available fields, so verify clinical substitutability directly in the FDA Orange Book.
- **Patent cliff (`analyze_patent_cliff`):** Aggregates all NDAs that share the resolved brand's trade name (whether you search by brand or by active ingredient), excludes delisted patents, and deduplicates patents across product numbers and use codes. The `latestListedExpiry` field reports the latest active listed patent or exclusivity date and includes a disclaimer because listed dates do not reflect litigation, settlements, or Paragraph IV challenges.
- **Biosimilar interchangeability (`get_biosimilar_interchangeability`):** Groups biosimilars by reference-product family. If a query matches multiple reference products (for example, `denosumab` matching both `Prolia` and `Xgeva`, or an applicant name such as `Pfizer`), the response sets `ambiguous: true` and lists `referenceProductFamilies` instead of merging unrelated families.

For schema and architecture details, read [Orange and Purple Book implementation guide](docs/orange-purple-book-implementation.md) and [Orange and Purple Book database schema](docs/orange-purple-book-schema.md).

## Development and Testing

```bash
npm run typecheck   # Run TypeScript type checking
npm run build       # Compile TypeScript to build/
npm run lint        # Run ESLint across src/
npm test            # Run all automated unit and MCP stdio tests
```
