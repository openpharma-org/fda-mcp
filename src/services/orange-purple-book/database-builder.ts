/**
 * Build SQLite database from Orange Book and Purple Book data using Node's built-in node:sqlite
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type {
  OrangeBookProduct,
  OrangeBookPatent,
  OrangeBookExclusivity,
  PurpleBookBiologic,
  DatabaseMetadata,
} from '../../types/orange-purple-book/index.js';
import { logger } from '../../logging/index.js';

export const SCHEMA_VERSION = '3';

function runTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback error
    }
    throw error;
  }
}

/**
 * Create database schema
 */
export function createSchema(db: DatabaseSync): void {
  logger.info('Creating database schema...');

  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ingredient TEXT NOT NULL,
      dosage_form TEXT,
      route TEXT,
      trade_name TEXT,
      applicant TEXT,
      applicant_full_name TEXT,
      strength TEXT,
      appl_type TEXT NOT NULL,
      appl_no TEXT NOT NULL,
      product_no TEXT NOT NULL,
      te_code TEXT,
      approval_date TEXT,
      rld TEXT,
      rs TEXT,
      type TEXT,
      UNIQUE(appl_type, appl_no, product_no)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS patents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      appl_type TEXT NOT NULL,
      appl_no TEXT NOT NULL,
      product_no TEXT NOT NULL,
      patent_no TEXT,
      patent_expire_date TEXT,
      drug_substance_flag TEXT,
      drug_product_flag TEXT,
      patent_use_code TEXT,
      delist_flag TEXT,
      submission_date TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS exclusivity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      appl_type TEXT NOT NULL,
      appl_no TEXT NOT NULL,
      product_no TEXT NOT NULL,
      exclusivity_code TEXT,
      exclusivity_date TEXT
    );
  `);

  // Note: multiple strengths/presentations share a single BLA number, so bla_number is NOT unique.
  db.exec(`
    CREATE TABLE IF NOT EXISTS biologics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bla_number TEXT NOT NULL,
      product_number TEXT,
      product_presentation TEXT,
      license_type TEXT,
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
      biosimilar TEXT,
      interchangeable TEXT,
      interchangeable_date TEXT,
      exclusivity_expiration_date TEXT,
      orphan_exclusivity TEXT,
      pediatric_exclusivity TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  logger.info('Schema created');
}

/**
 * Create indexes for faster queries
 */
export function createIndexes(db: DatabaseSync): void {
  logger.info('Creating indexes...');

  db.exec('CREATE INDEX IF NOT EXISTS idx_products_ingredient ON products(ingredient)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_trade_name ON products(trade_name)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_appl_no ON products(appl_type, appl_no)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_te_code ON products(te_code)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_rld ON products(rld)');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_products_anda_ingredient_form_te
    ON products(UPPER(ingredient), UPPER(dosage_form), UPPER(route), te_code, applicant, strength)
    WHERE appl_type = 'A'
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_products_anda_ingredient_te
    ON products(UPPER(ingredient), te_code, applicant, strength)
    WHERE appl_type = 'A'
  `);

  db.exec('CREATE INDEX IF NOT EXISTS idx_patents_appl_no ON patents(appl_type, appl_no)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_patents_patent_no ON patents(patent_no)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_patents_expire_date ON patents(patent_expire_date)');

  db.exec('CREATE INDEX IF NOT EXISTS idx_exclusivity_appl_no ON exclusivity(appl_type, appl_no)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_exclusivity_code ON exclusivity(exclusivity_code)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_exclusivity_date ON exclusivity(exclusivity_date)');

  db.exec('CREATE INDEX IF NOT EXISTS idx_biologics_bla ON biologics(bla_number)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_biologics_proper_name ON biologics(proper_name)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_biologics_proprietary_name ON biologics(proprietary_name)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_biologics_ref_prop ON biologics(reference_product_proprietary_name)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_biologics_ref_proper ON biologics(reference_product_proper_name)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_biologics_biosimilar ON biologics(biosimilar)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_biologics_interchangeable ON biologics(interchangeable)');

  logger.info('Indexes created');
}

/**
 * Create full-text search tables
 */
export function createFTS(db: DatabaseSync): void {
  logger.info('Creating full-text search tables...');

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
      ingredient,
      trade_name,
      applicant_full_name
    );
  `);

  db.exec(`
    INSERT INTO products_fts(rowid, ingredient, trade_name, applicant_full_name)
    SELECT id, ingredient, trade_name, applicant_full_name FROM products;
  `);

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS biologics_fts USING fts5(
      proper_name,
      proprietary_name,
      applicant_full_name,
      reference_product_proper_name,
      reference_product_proprietary_name
    );
  `);

  db.exec(`
    INSERT INTO biologics_fts(
      rowid,
      proper_name,
      proprietary_name,
      applicant_full_name,
      reference_product_proper_name,
      reference_product_proprietary_name
    )
    SELECT
      id,
      proper_name,
      proprietary_name,
      applicant_full_name,
      reference_product_proper_name,
      reference_product_proprietary_name
    FROM biologics;
  `);

  logger.info('FTS tables created and populated');
}

export function insertProducts(db: DatabaseSync, products: OrangeBookProduct[]): void {
  const insert = db.prepare(`
    INSERT OR REPLACE INTO products (
      ingredient, dosage_form, route, trade_name, applicant, applicant_full_name,
      strength, appl_type, appl_no, product_no, te_code, approval_date,
      rld, rs, type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  runTransaction(db, () => {
    for (const p of products) {
      insert.run(
        p.ingredient, p.dosageForm, p.route, p.tradeName, p.applicant, p.applicantFullName,
        p.strength, p.applType, p.applNo, p.productNo, p.teCode, p.approvalDate,
        p.rld, p.rs, p.type
      );
    }
  });
}

export function insertPatents(db: DatabaseSync, patents: OrangeBookPatent[]): void {
  const insert = db.prepare(`
    INSERT INTO patents (
      appl_type, appl_no, product_no, patent_no, patent_expire_date,
      drug_substance_flag, drug_product_flag, patent_use_code,
      delist_flag, submission_date
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  runTransaction(db, () => {
    for (const p of patents) {
      insert.run(
        p.applType, p.applNo, p.productNo, p.patentNo, p.patentExpireDate,
        p.drugSubstanceFlag, p.drugProductFlag, p.patentUseCode,
        p.delistFlag, p.submissionDate
      );
    }
  });
}

export function insertExclusivity(db: DatabaseSync, exclusivity: OrangeBookExclusivity[]): void {
  const insert = db.prepare(`
    INSERT INTO exclusivity (
      appl_type, appl_no, product_no, exclusivity_code, exclusivity_date
    ) VALUES (?, ?, ?, ?, ?)
  `);

  runTransaction(db, () => {
    for (const e of exclusivity) {
      insert.run(e.applType, e.applNo, e.productNo, e.exclusivityCode, e.exclusivityDate);
    }
  });
}

export function insertBiologics(db: DatabaseSync, biologics: PurpleBookBiologic[]): void {
  const insert = db.prepare(`
    INSERT INTO biologics (
      bla_number, product_number, product_presentation, license_type,
      proper_name, proprietary_name, date_of_licensure,
      licensure_status, marketing_status, applicant, applicant_full_name,
      strength, dosage_form, route_of_administration,
      reference_product, reference_product_proper_name, reference_product_proprietary_name,
      biosimilar, interchangeable, interchangeable_date,
      exclusivity_expiration_date, orphan_exclusivity, pediatric_exclusivity
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  runTransaction(db, () => {
    for (const b of biologics) {
      insert.run(
        b.blaNumber, b.productNumber || '', b.productPresentation || '', b.licenseType || '',
        b.properName, b.proprietaryName, b.dateOfLicensure,
        b.licensureStatus, b.marketingStatus, b.applicant, b.applicantFullName,
        b.strength, b.dosageForm, b.routeOfAdministration,
        b.referenceProduct, b.referenceProductProperName, b.referenceProductProprietaryName,
        b.biosimilar, b.interchangeable, b.interchangeableDate,
        b.exclusivityExpirationDate, b.orphanExclusivity, b.pediatricExclusivity
      );
    }
  });
}

export function insertMetadata(db: DatabaseSync, metadata: DatabaseMetadata): void {
  const insert = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');

  runTransaction(db, () => {
    insert.run('version', metadata.version);
    insert.run('schema_version', metadata.schemaVersion || SCHEMA_VERSION);
    insert.run('orange_book_date', metadata.orangeBookDate);
    insert.run('purple_book_date', metadata.purpleBookDate);
    insert.run('purple_book_status', metadata.purpleBookStatus || 'ok');
    insert.run('created_at', metadata.createdAt);
    insert.run('updated_at', metadata.updatedAt);
  });
}

/**
 * Build a fresh, standalone SQLite database into a temporary file in rollback-journal
 * mode (no WAL sidecars), close it, and atomically rename it into `dbPath`.
 */
export function buildDatabase(
  dbPath: string,
  orangeBook: {
    products: OrangeBookProduct[];
    patents: OrangeBookPatent[];
    exclusivity: OrangeBookExclusivity[];
  },
  purpleBook: PurpleBookBiologic[],
  metadata: DatabaseMetadata
): void {
  logger.info('Building Orange/Purple Book database...');

  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tmpPath = `${dbPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const db = new DatabaseSync(tmpPath);

  try {
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA synchronous = NORMAL');

    createSchema(db);
    insertProducts(db, orangeBook.products);
    insertPatents(db, orangeBook.patents);
    insertExclusivity(db, orangeBook.exclusivity);
    insertBiologics(db, purpleBook);
    insertMetadata(db, metadata);
    createIndexes(db);
    createFTS(db);
    db.exec('PRAGMA optimize');
  } catch (error) {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error
    }
    throw error;
  }

  db.close();
  fs.renameSync(tmpPath, dbPath);
  logger.info('Database built and atomically installed');
}
