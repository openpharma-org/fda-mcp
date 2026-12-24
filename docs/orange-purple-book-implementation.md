# Orange and Purple Book Implementation Guide

## Overview

The server integrates FDA Orange Book data (small-molecule drug products, patents, and exclusivity) and FDA Purple Book data (licensed biologics, biosimilars, and interchangeable biosimilars) through a runtime download-and-cache SQLite database. The implementation uses Node's built-in `node:sqlite` module and requires no native C++ addons.

## Components

1. **Types** ([src/types/orange-purple-book/index.ts](../src/types/orange-purple-book/index.ts))
   Defines TypeScript interfaces for Orange Book records, Purple Book records, query results, and database metadata.
2. **Downloader** ([src/services/orange-purple-book/downloader.ts](../src/services/orange-purple-book/downloader.ts))
   Downloads the official FDA Orange Book ZIP archive (`https://www.fda.gov/media/76860/download`) and discovers the newest monthly FDA Purple Book CSV download URL sorted chronologically.
3. **Parsers** ([src/services/orange-purple-book/orange-book-parser.ts](../src/services/orange-purple-book/orange-book-parser.ts), [src/services/orange-purple-book/purple-book-parser.ts](../src/services/orange-purple-book/purple-book-parser.ts))
   Parses tilde-delimited Orange Book files (`products.txt`, `patent.txt`, `exclusivity.txt`) and RFC 4180 Purple Book CSV files. The Purple Book parser selects the final data header (ignoring the top monthly-changes section), retains multiple presentations that share one BLA number, and derives `biosimilar` and `interchangeable` flags from `License Type`.
4. **Database Builder** ([src/services/orange-purple-book/database-builder.ts](../src/services/orange-purple-book/database-builder.ts))
   Builds a standalone SQLite database (schema version `3`) inside a temporary file in `DELETE` journal mode, creates B-tree, partial expression, and FTS5 indexes, closes the file, and renames it atomically into `data/orange-purple-book.db`.
5. **Service Layer** ([src/services/orange-purple-book/index.ts](../src/services/orange-purple-book/index.ts))
   Manages cross-process build locking (with PID liveness checks and ownership tokens), inode/mtime metadata caching, stale-database fallback when the FDA network is unavailable, and all six query methods.

## Query Methods

### `search_orange_book`

Searches `products_fts` using sanitized, token-quoted FTS5 queries so that hyphenated names (such as `5-fluorouracil`) do not fail as FTS operators. Exact trade-name and ingredient matches rank first. The response returns `brandProducts`, `genericProducts`, `totalCount`, `returnedCount`, `totalMatching`, and `isTruncated`.

### `get_therapeutic_equivalents`

1. Resolves the Reference Listed Drug (RLD) from matching brand products, or falls back to another matching brand product or an FTS ingredient search if no RLD row matches.
2. Queries ANDA generics that match the reference product's `ingredient`, `dosage_form`, and `route` via the partial expression index `idx_products_anda_ingredient_form_te` (falling back to ingredient-only matching if `dosage_form` or `route` is absent).
3. Parses comma-separated FDA TE codes (such as `AB1,AB2`) into sets and classifies every FDA A-rated code (`AB`, `AP`, `AA`, `AT`, `AN`, `AO`).
4. Separates results into five arrays so that callers can inspect equivalence groups and limitations explicitly:
   - `teRatedGenerics`: A-rated generics that match the selected reference's formulation, route, numbered TE group (when present), and strength (when both reference and generic strengths are present).
   - `otherStrengthTeRatedGenerics`: A-rated generics in the same formulation, route, and TE group at other strengths.
   - `otherTeGroupGenerics`: A-rated generics in the same formulation and route that belong to a different numbered TE group (for example, `AB1` vs `AB2`).
   - `nonTeGenerics`: non-A-rated or unrated generics in the same formulation and route.
   - `otherFormulationGenerics`: generics that share the active ingredient in a different dosage form or route (for example, liposomal vs conventional injectable doxorubicin).

Because a non-RLD fallback or missing strength/form metadata can broaden matches, verify clinical substitutability directly in the official FDA Orange Book.

### `get_patent_exclusivity`

Normalizes unpadded or prefixed application numbers (for example, `21500`, `NDA21500`, `NDA 021500`, or `ANDA75123`) to 6-digit Orange Book format and returns matching `patents` and `exclusivity` rows.

### `analyze_patent_cliff`

1. Resolves the primary brand's trade name whether you search by brand name or by active ingredient.
2. Aggregates patents and exclusivity across all NDAs that share that trade name (for example, all three NDAs for `Imbruvica`).
3. Excludes patents with a non-empty `delistFlag`, deduplicates patents across product numbers and use codes, and sorts all expiration dates chronologically.
4. Returns `latestListedExpiry` (and `genericEntryEstimate` for backward compatibility), `yearsUntilLOE`, `applicationsAnalyzed`, `otherMatchingBrands` when applicable, and a disclaimer stating that listed dates do not account for patent litigation, settlements, or Paragraph IV challenges.

### `search_purple_book`

Searches `biologics_fts` across `proper_name`, `proprietary_name`, `applicant_full_name`, `reference_product_proper_name`, and `reference_product_proprietary_name`. If the last Purple Book download failed and no cached biologics exist, the method throws an explicit error instead of returning an empty list.

### `get_biosimilar_interchangeability`

Checks direct reference-product matches first and falls back to FTS search. Both paths group biosimilars by reference-product family. If multiple reference products match (for example, `denosumab` matching both `Prolia` and `Xgeva`), the method returns `ambiguous: true` with `referenceProductFamilies` instead of merging unrelated families.

## Refresh and Failure Handling

- **Healthy freshness window:** 30 days (`MAX_AGE_DAYS = 30`).
- **Purple Book recovery window:** 30 minutes (`PURPLE_BOOK_RETRY_MS`) when `purple_book_status` is `unavailable` or `stale`.
- **Network outage fallback:** If a refresh fails and a valid schema-v3 database already exists on disk, the server keeps serving that database during a 15-minute backoff window.
- **External swap detection:** On warm searches, `isDatabaseFresh()` reuses cached metadata when the file's inode and `mtimeMs` match, and reopens the database immediately if another process replaces the file.

## Dependencies

- `node:sqlite` (built into Node.js `^22.13.0 || >=24.0.0`)
- `adm-zip` (extracts the FDA Orange Book ZIP archive)

No native SQLite or Excel dependencies (`better-sqlite3`, `xlsx`) are required.

For table and index definitions, read [Orange and Purple Book database schema](orange-purple-book-schema.md).
