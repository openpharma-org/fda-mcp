# Orange and Purple Book SQLite Database Schema

This document describes schema version `3` of `data/orange-purple-book.db`, which the server builds with Node's built-in `node:sqlite` module.

## Tables

### `products`

Stores FDA Orange Book brand (`appl_type = 'N'`) and generic (`appl_type = 'A'`) products.

```sql
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ingredient TEXT NOT NULL,
  dosage_form TEXT,
  route TEXT,
  trade_name TEXT,
  applicant TEXT,
  applicant_full_name TEXT,
  strength TEXT,
  appl_type TEXT NOT NULL,        -- 'N' (NDA) or 'A' (ANDA)
  appl_no TEXT NOT NULL,          -- 6-digit zero-padded application number
  product_no TEXT NOT NULL,
  te_code TEXT,                   -- Therapeutic Equivalence code(s), e.g. AB, AP, AB1,AB2
  approval_date TEXT,
  rld TEXT,                       -- Reference Listed Drug ('Yes' or 'No')
  rs TEXT,                        -- Reference Standard ('Yes' or 'No')
  type TEXT,                      -- 'RX', 'OTC', or 'DISCN'
  UNIQUE(appl_type, appl_no, product_no)
);
```

### `patents`

Stores FDA Orange Book patent listings linked to NDA products.

```sql
CREATE TABLE IF NOT EXISTS patents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  appl_type TEXT NOT NULL,
  appl_no TEXT NOT NULL,
  product_no TEXT NOT NULL,
  patent_no TEXT,
  patent_expire_date TEXT,
  drug_substance_flag TEXT,       -- 'Y' if the patent covers the drug substance
  drug_product_flag TEXT,         -- 'Y' if the patent covers the drug product
  patent_use_code TEXT,           -- U-XXX method-of-use code
  delist_flag TEXT,               -- Non-empty when delisted
  submission_date TEXT
);
```

### `exclusivity`

Stores FDA Orange Book exclusivity periods linked to NDA products.

```sql
CREATE TABLE IF NOT EXISTS exclusivity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  appl_type TEXT NOT NULL,
  appl_no TEXT NOT NULL,
  product_no TEXT NOT NULL,
  exclusivity_code TEXT,          -- NCE, ODE, PED, I-XXX, etc.
  exclusivity_date TEXT
);
```

### `biologics`

Stores FDA Purple Book biological products parsed from the monthly FDA CSV download. Multiple strengths and presentations share a single `bla_number`, so `bla_number` is not unique.

```sql
CREATE TABLE IF NOT EXISTS biologics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bla_number TEXT NOT NULL,
  product_number TEXT,
  product_presentation TEXT,
  license_type TEXT,              -- e.g. '351(a)', '351(k) Biosimilar', '351(k) Interchangeable'
  proper_name TEXT,
  proprietary_name TEXT,
  date_of_licensure TEXT,
  licensure_status TEXT,
  marketing_status TEXT,
  applicant TEXT,
  applicant_full_name TEXT,
  strength TEXT,
  dosage_form TEXT,
  route_of_administration TEXT,
  reference_product TEXT,
  reference_product_proper_name TEXT,
  reference_product_proprietary_name TEXT,
  biosimilar TEXT,                -- 'Yes' or 'No'
  interchangeable TEXT,           -- 'Yes' or 'No'
  interchangeable_date TEXT,
  exclusivity_expiration_date TEXT,
  orphan_exclusivity TEXT,
  pediatric_exclusivity TEXT
);
```

### `metadata`

Stores build version, schema version, and dataset health status.

```sql
CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

Standard keys:
- `version`: build year-month (`YYYY-MM`).
- `schema_version`: `'3'`.
- `orange_book_date`: download date (`YYYY-MM-DD`).
- `purple_book_date`: download date (`YYYY-MM-DD`) or empty string when unavailable.
- `purple_book_status`: `'ok'`, `'stale'` (cached rows preserved after a failed refresh), or `'unavailable'`.
- `created_at` and `updated_at`: ISO 8601 timestamps.

## Indexes

```sql
CREATE INDEX IF NOT EXISTS idx_products_ingredient ON products(ingredient);
CREATE INDEX IF NOT EXISTS idx_products_trade_name ON products(trade_name);
CREATE INDEX IF NOT EXISTS idx_products_appl_no ON products(appl_type, appl_no);
CREATE INDEX IF NOT EXISTS idx_products_te_code ON products(te_code);
CREATE INDEX IF NOT EXISTS idx_products_rld ON products(rld);

-- Partial expression indexes for fast therapeutic-equivalence lookups
CREATE INDEX IF NOT EXISTS idx_products_anda_ingredient_form_te
ON products(UPPER(ingredient), UPPER(dosage_form), UPPER(route), te_code, applicant, strength)
WHERE appl_type = 'A';

CREATE INDEX IF NOT EXISTS idx_products_anda_ingredient_te
ON products(UPPER(ingredient), te_code, applicant, strength)
WHERE appl_type = 'A';

CREATE INDEX IF NOT EXISTS idx_patents_appl_no ON patents(appl_type, appl_no);
CREATE INDEX IF NOT EXISTS idx_patents_patent_no ON patents(patent_no);
CREATE INDEX IF NOT EXISTS idx_patents_expire_date ON patents(patent_expire_date);

CREATE INDEX IF NOT EXISTS idx_exclusivity_appl_no ON exclusivity(appl_type, appl_no);
CREATE INDEX IF NOT EXISTS idx_exclusivity_code ON exclusivity(exclusivity_code);
CREATE INDEX IF NOT EXISTS idx_exclusivity_date ON exclusivity(exclusivity_date);

CREATE INDEX IF NOT EXISTS idx_biologics_bla ON biologics(bla_number);
CREATE INDEX IF NOT EXISTS idx_biologics_proper_name ON biologics(proper_name);
CREATE INDEX IF NOT EXISTS idx_biologics_proprietary_name ON biologics(proprietary_name);
CREATE INDEX IF NOT EXISTS idx_biologics_ref_prop ON biologics(reference_product_proprietary_name);
CREATE INDEX IF NOT EXISTS idx_biologics_ref_proper ON biologics(reference_product_proper_name);
CREATE INDEX IF NOT EXISTS idx_biologics_biosimilar ON biologics(biosimilar);
CREATE INDEX IF NOT EXISTS idx_biologics_interchangeable ON biologics(interchangeable);
```

## Full-Text Search Tables

The builder populates two FTS5 virtual tables inside the temporary database before closing and atomically renaming it into `data/orange-purple-book.db`:

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
  ingredient,
  trade_name,
  applicant_full_name
);

CREATE VIRTUAL TABLE IF NOT EXISTS biologics_fts USING fts5(
  proper_name,
  proprietary_name,
  applicant_full_name,
  reference_product_proper_name,
  reference_product_proprietary_name
);
```

## Data Sources

- **Orange Book ZIP:** `products.txt`, `patent.txt`, and `exclusivity.txt` (tilde-delimited text files).
- **Purple Book CSV:** Monthly FDA CSV export (`purplebook-search-<Month>-data-download.csv`).

## Therapeutic Equivalence (TE) Codes

| Code prefix | Meaning |
| --- | --- |
| `AB` | Meets bioequivalence requirements; numbered variants (`AB1`, `AB2`, `AB3`, `AB4`) indicate separate equivalence groups |
| `AA` | Conventional dosage forms with no known bioequivalence problems |
| `AN` | Solutions and powders for aerosolization |
| `AO` | Injectable oil solutions |
| `AP` | Injectable aqueous solutions |
| `AT` | Topical products |
| `B*` (`BC`, `BD`, `BE`, `BN`, `BP`, `BR`, `BS`, `BT`, `BX`) | Not rated as therapeutically equivalent |

For service architecture and query behavior, read [Orange and Purple Book implementation guide](orange-purple-book-implementation.md).
