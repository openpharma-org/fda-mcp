/**
 * Orange/Purple Book Database Service
 * Handles runtime download, caching, and querying using Node's built-in node:sqlite
 */

import { DatabaseSync } from 'node:sqlite';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { downloadAll } from './downloader.js';
import { parseOrangeBook } from './orange-book-parser.js';
import { parsePurpleBook } from './purple-book-parser.js';
import { buildDatabase, SCHEMA_VERSION } from './database-builder.js';
import type {
  OrangeBookSearchResult,
  TherapeuticEquivalentsResult,
  PatentExclusivityResult,
  PatentCliffAnalysis,
  PurpleBookSearchResult,
  BiosimilarInterchangeabilityResult,
  DatabaseMetadata,
  OrangeBookProduct,
  PurpleBookBiologic,
} from '../../types/orange-purple-book/index.js';
import { logger } from '../../logging/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_DATA_DIR = path.join(__dirname, '../../../data');
const MAX_AGE_DAYS = 30;
const PURPLE_BOOK_RETRY_MS = 30 * 60 * 1000;
const REFRESH_FAILURE_BACKOFF_MS = 15 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;

/**
 * Sanitize arbitrary user drug names for safe SQLite FTS5 MATCH queries.
 * Quotes every whitespace-delimited token so hyphens (e.g. 5-fluorouracil, T-DM1, RC-220)
 * and FTS operators are treated as literal characters.
 */
export function sanitizeFtsQuery(input: string): string {
  const tokens = input
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  return tokens.join(' ');
}

/**
 * Normalize an NDA/ANDA application number to 6-digit zero-padded Orange Book format.
 */
export function normalizeApplicationNumber(raw: string): { applNo: string; applType?: 'N' | 'A' } {
  const trimmed = raw.trim().toUpperCase();
  let applType: 'N' | 'A' | undefined;
  let digits = trimmed;

  if (trimmed.startsWith('ANDA')) {
    applType = 'A';
    digits = trimmed.slice(4).trim();
  } else if (trimmed.startsWith('NDA')) {
    applType = 'N';
    digits = trimmed.slice(3).trim();
  } else if (trimmed.startsWith('A') && /^\d+$/.test(trimmed.slice(1))) {
    applType = 'A';
    digits = trimmed.slice(1);
  } else if (trimmed.startsWith('N') && /^\d+$/.test(trimmed.slice(1))) {
    applType = 'N';
    digits = trimmed.slice(1);
  }

  digits = digits.replace(/^[-\s]+/, '');
  if (/^\d+$/.test(digits)) {
    digits = digits.padStart(6, '0');
  }

  return { applNo: digits, applType };
}

function parseDate(dateStr: string): Date | null {
  if (!dateStr) return null;
  const parsed = new Date(dateStr);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function sortByDate(dateStrA: string, dateStrB: string): number {
  const dateA = parseDate(dateStrA);
  const dateB = parseDate(dateStrB);
  if (!dateA && !dateB) return 0;
  if (!dateA) return 1;
  if (!dateB) return -1;
  return dateA.getTime() - dateB.getTime();
}

function convertProduct(p: Record<string, any>): OrangeBookProduct {
  return {
    id: p.id,
    ingredient: p.ingredient,
    dosageForm: p.dosage_form,
    route: p.route,
    tradeName: p.trade_name,
    applicant: p.applicant,
    applicantFullName: p.applicant_full_name,
    strength: p.strength,
    applType: p.appl_type,
    applNo: p.appl_no,
    productNo: p.product_no,
    teCode: p.te_code,
    approvalDate: p.approval_date,
    rld: p.rld,
    rs: p.rs,
    type: p.type,
  };
}

function convertBiologic(b: Record<string, any>): PurpleBookBiologic {
  return {
    id: b.id,
    blaNumber: b.bla_number,
    productNumber: b.product_number || '',
    productPresentation: b.product_presentation || '',
    licenseType: b.license_type || '',
    properName: b.proper_name,
    proprietaryName: b.proprietary_name,
    dateOfLicensure: b.date_of_licensure,
    licensureStatus: b.licensure_status,
    marketingStatus: b.marketing_status,
    applicant: b.applicant,
    applicantFullName: b.applicant_full_name,
    strength: b.strength,
    dosageForm: b.dosage_form,
    routeOfAdministration: b.route_of_administration,
    referenceProduct: b.reference_product,
    referenceProductProperName: b.reference_product_proper_name,
    referenceProductProprietaryName: b.reference_product_proprietary_name,
    biosimilar: b.biosimilar,
    interchangeable: b.interchangeable,
    interchangeableDate: b.interchangeable_date,
    exclusivityExpirationDate: b.exclusivity_expiration_date,
    orphanExclusivity: b.orphan_exclusivity,
    pediatricExclusivity: b.pediatric_exclusivity,
  };
}

/**
 * Main Orange/Purple Book Database Service
 */
export class OrangePurpleBookService {
  private db: DatabaseSync | null = null;
  private dbIno: number | null = null;
  private dbMtimeMs: number | null = null;
  private lastRefreshFailureAt: number | null = null;
  private initPromise: Promise<void> | null = null;
  private dataDir: string;
  private dbPath: string;
  private lockPath: string;

  constructor(dataDir: string = DEFAULT_DATA_DIR) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'orange-purple-book.db');
    this.lockPath = path.join(dataDir, '.build.lock');
  }

  /**
   * Ensure database is ready (downloads and builds if needed).
   * Always clears `initPromise` in `finally` so transient failures can be retried.
   */
  async ensureReady(): Promise<void> {
    if (this.initPromise) {
      return this.initPromise;
    }

    if (this.db && this.isDatabaseFresh() && !this.hasDatabaseFileChanged()) {
      return;
    }

    const promise = this.initialize();
    this.initPromise = promise;
    try {
      await promise;
    } finally {
      if (this.initPromise === promise) {
        this.initPromise = null;
      }
    }
  }

  private hasDatabaseFileChanged(): boolean {
    if (!this.db || !fs.existsSync(this.dbPath)) {
      return true;
    }
    const stat = fs.statSync(this.dbPath);
    return stat.ino !== this.dbIno || stat.mtimeMs !== this.dbMtimeMs;
  }

  private hasValidSchemaOnDisk(): boolean {
    if (!fs.existsSync(this.dbPath)) {
      return false;
    }
    try {
      const checkDb = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        const row = checkDb
          .prepare("SELECT value FROM metadata WHERE key = 'schema_version'")
          .get() as { value?: string } | undefined;
        return row?.value === SCHEMA_VERSION;
      } finally {
        checkDb.close();
      }
    } catch {
      return false;
    }
  }

  private async initialize(): Promise<void> {
    if (this.isDatabaseFresh()) {
      if (!this.db || this.hasDatabaseFileChanged()) {
        logger.info('[Orange/Purple Book] Opening existing database');
        this.reopenReadOnly();
      }
      return;
    }

    // If a recent refresh failed and a valid schema DB exists on disk, keep serving it during backoff
    if (
      this.lastRefreshFailureAt !== null &&
      Date.now() - this.lastRefreshFailureAt < REFRESH_FAILURE_BACKOFF_MS &&
      this.hasValidSchemaOnDisk()
    ) {
      if (!this.db || this.hasDatabaseFileChanged()) {
        this.reopenReadOnly();
      }
      return;
    }

    logger.info('[Orange/Purple Book] Database not found, outdated schema, or stale. Rebuilding...');
    try {
      await this.withBuildLock(async () => {
        // Re-check after acquiring lock in case another process just rebuilt it
        if (this.isDatabaseFresh()) {
          this.reopenReadOnly();
          return;
        }
        await this.downloadAndBuild();
      });
      this.lastRefreshFailureAt = null;
    } catch (error) {
      this.lastRefreshFailureAt = Date.now();
      if (this.hasValidSchemaOnDisk()) {
        logger.warn('[Orange/Purple Book] Refresh failed; continuing with existing database', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!this.db || this.hasDatabaseFileChanged()) {
          this.reopenReadOnly();
        }
        return;
      }
      throw error;
    }
  }

  private reopenReadOnly(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close error
      }
      this.db = null;
    }
    const stat = fs.statSync(this.dbPath);
    this.db = new DatabaseSync(this.dbPath, { readOnly: true });
    this.dbIno = stat.ino;
    this.dbMtimeMs = stat.mtimeMs;
  }

  private isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error: any) {
      return error?.code !== 'ESRCH';
    }
  }

  private async withBuildLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }

    const token = crypto.randomBytes(12).toString('hex');
    const deadline = Date.now() + 120_000;
    let lockFd: number | null = null;

    while (lockFd === null) {
      try {
        lockFd = fs.openSync(this.lockPath, 'wx');
        fs.writeFileSync(lockFd, `${process.pid}\n${token}\n${Date.now()}\n`);
      } catch (error: any) {
        if (error?.code !== 'EEXIST') throw error;
        let reclaimed = false;
        try {
          const stat = fs.statSync(this.lockPath);
          const contents = fs.readFileSync(this.lockPath, 'utf8');
          const ownerPid = parseInt(contents.split('\n')[0] || '', 10);
          const staleByAge = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
          const staleByPid = Number.isInteger(ownerPid) && !this.isProcessAlive(ownerPid);
          if (staleByAge || staleByPid) {
            fs.unlinkSync(this.lockPath);
            reclaimed = true;
          }
        } catch {
          reclaimed = true;
        }
        if (reclaimed) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for Orange/Purple Book database build lock');
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    try {
      return await fn();
    } finally {
      try {
        fs.closeSync(lockFd);
      } catch {
        // Ignore
      }
      try {
        // Only remove the lock file if we still own it
        const current = fs.readFileSync(this.lockPath, 'utf8');
        if (current.includes(token)) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        // Ignore
      }
    }
  }

  /**
   * Check if database exists, matches current schema version, and is within its
   * freshness window (30 days when healthy, or 30 minutes when Purple Book is
   * unavailable/stale so recovery happens promptly).
   */
  private isDatabaseFresh(): boolean {
    if (!fs.existsSync(this.dbPath)) {
      return false;
    }

    const stats = fs.statSync(this.dbPath);
    const age = Date.now() - stats.mtimeMs;
    const maxAge = MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    if (age > maxAge) {
      logger.warn(`[Orange/Purple Book] Database is ${Math.round(age / (24 * 60 * 60 * 1000))} days old (max: ${MAX_AGE_DAYS} days)`);
      return false;
    }

    try {
      const checkDb = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        const rows = checkDb
          .prepare("SELECT key, value FROM metadata WHERE key IN ('schema_version', 'purple_book_status')")
          .all() as Array<{ key: string; value: string }>;
        const meta = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        if (meta.schema_version !== SCHEMA_VERSION) {
          return false;
        }
        if (
          (meta.purple_book_status === 'unavailable' || meta.purple_book_status === 'stale') &&
          age > PURPLE_BOOK_RETRY_MS
        ) {
          return false;
        }
        return true;
      } finally {
        checkDb.close();
      }
    } catch {
      return false;
    }
  }

  /**
   * Load previously cached Purple Book biologics (if any) so a transient Purple Book
   * download failure doesn't erase valid historical Purple Book data.
   */
  private loadExistingBiologics(): { biologics: PurpleBookBiologic[]; purpleBookDate: string } | null {
    if (!fs.existsSync(this.dbPath)) return null;
    try {
      const prev = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        const statusRow = prev
          .prepare("SELECT value FROM metadata WHERE key = 'purple_book_status'")
          .get() as { value?: string } | undefined;
        if (statusRow?.value === 'unavailable') return null;
        const rows = prev.prepare('SELECT * FROM biologics').all() as Array<Record<string, any>>;
        if (rows.length === 0) return null;
        const dateRow = prev
          .prepare("SELECT value FROM metadata WHERE key = 'purple_book_date'")
          .get() as { value?: string } | undefined;
        return {
          biologics: rows.map(convertBiologic),
          purpleBookDate: dateRow?.value || '',
        };
      } finally {
        prev.close();
      }
    } catch {
      return null;
    }
  }

  private async downloadAndBuild(): Promise<void> {
    const tempDir = path.join(
      this.dataDir,
      `temp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );
    fs.mkdirSync(tempDir, { recursive: true });

    try {
      const { orangeBookPath, purpleBookPath } = await downloadAll(tempDir, (progress) => {
        if (progress.percent % 20 === 0) {
          logger.info(`[Orange/Purple Book] ${progress.name}: ${progress.percent}%`);
        }
      });

      const orangeBook = parseOrangeBook(orangeBookPath);

      const today = new Date().toISOString().split('T')[0];
      let purpleBook: PurpleBookBiologic[] = [];
      let purpleBookDate = today;
      let purpleBookStatus: 'ok' | 'stale' | 'unavailable' = 'ok';

      if (purpleBookPath) {
        try {
          purpleBook = parsePurpleBook(purpleBookPath);
        } catch (error) {
          logger.warn('Failed to parse Purple Book CSV; checking cached fallback', {
            error: error instanceof Error ? error.message : String(error),
          });
          purpleBookStatus = 'unavailable';
        }
      } else {
        purpleBookStatus = 'unavailable';
      }

      if (purpleBookStatus === 'unavailable') {
        const cached = this.loadExistingBiologics();
        if (cached) {
          purpleBook = cached.biologics;
          purpleBookDate = cached.purpleBookDate || today;
          purpleBookStatus = 'stale';
          logger.info(`Preserved ${purpleBook.length} cached Purple Book biologics (marked stale for retry)`);
        } else {
          purpleBookDate = '';
        }
      }

      const metadata: DatabaseMetadata = {
        version: new Date().toISOString().slice(0, 7),
        schemaVersion: SCHEMA_VERSION,
        orangeBookDate: today,
        purpleBookDate,
        purpleBookStatus,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      if (this.db) {
        try {
          this.db.close();
        } catch {
          // Ignore
        }
        this.db = null;
      }

      buildDatabase(this.dbPath, orangeBook, purpleBook, metadata);
      this.reopenReadOnly();
      logger.info('Orange/Purple Book database ready');
    } finally {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }

  private getDb(): DatabaseSync {
    if (!this.db) {
      throw new Error('Database not initialized. Call ensureReady() first.');
    }
    return this.db;
  }

  /**
   * Search Orange Book by drug name.
   * Applies brand filtering before LIMIT and prioritizes exact trade-name matches.
   */
  searchOrangeBook(drugName: string, includeGenerics = true): OrangeBookSearchResult {
    const db = this.getDb();
    const ftsQuery = sanitizeFtsQuery(drugName);
    if (!ftsQuery) {
      return { brandProducts: [], genericProducts: [], totalCount: 0 };
    }

    const normalizedName = drugName.trim().toUpperCase();
    const applFilter = includeGenerics ? '' : "AND p.appl_type = 'N'";

    const query = `
      SELECT p.* FROM products p
      JOIN products_fts fts ON p.id = fts.rowid
      WHERE products_fts MATCH ?
      ${applFilter}
      ORDER BY
        CASE
          WHEN UPPER(p.trade_name) = ? THEN 0
          WHEN UPPER(p.ingredient) = ? THEN 1
          ELSE 2
        END,
        p.rld DESC,
        p.trade_name,
        p.ingredient
      LIMIT 100
    `;

    const rows = db.prepare(query).all(ftsQuery, normalizedName, normalizedName) as Array<Record<string, any>>;
    const convertedProducts = rows.map(convertProduct);

    const brandProducts = convertedProducts.filter((p) => p.applType === 'N');
    const genericProducts = includeGenerics
      ? convertedProducts.filter((p) => p.applType === 'A')
      : [];

    return {
      brandProducts,
      genericProducts,
      totalCount: brandProducts.length + genericProducts.length,
    };
  }

  /**
   * Get therapeutic equivalents for a drug.
   * Resolves the Reference Listed Drug (brand) first, then queries all ANDA generics
   * sharing its active ingredient directly (avoiding FTS brand-name misses and LIMIT caps).
   */
  getTherapeuticEquivalents(drugName: string): TherapeuticEquivalentsResult {
    const db = this.getDb();
    const brandResult = this.searchOrangeBook(drugName, false);
    const rld =
      brandResult.brandProducts.find((p) => p.rld === 'Yes') ||
      brandResult.brandProducts[0] ||
      null;

    let genericProducts: OrangeBookProduct[];
    if (rld) {
      const rows = db
        .prepare(`
          SELECT * FROM products
          WHERE appl_type = 'A' AND UPPER(ingredient) = UPPER(?)
          ORDER BY te_code, applicant, strength
        `)
        .all(rld.ingredient) as Array<Record<string, any>>;
      genericProducts = rows.map(convertProduct);
    } else {
      genericProducts = this.searchOrangeBook(drugName, true).genericProducts;
    }

    const teRatedGenerics = genericProducts.filter((p) => p.teCode?.startsWith('AB'));
    const nonTeGenerics = genericProducts.filter((p) => !p.teCode?.startsWith('AB'));

    return {
      referenceListedDrug: rld,
      teRatedGenerics,
      nonTeGenerics,
    };
  }

  /**
   * Get patent and exclusivity data for an application (handles unpadded or prefixed NDA/ANDA numbers)
   */
  getPatentExclusivity(ndaNumber: string): PatentExclusivityResult {
    const db = this.getDb();
    const { applNo, applType } = normalizeApplicationNumber(ndaNumber);

    const product = (applType
      ? db.prepare('SELECT * FROM products WHERE appl_type = ? AND appl_no = ? LIMIT 1').get(applType, applNo)
      : db.prepare('SELECT * FROM products WHERE appl_no = ? ORDER BY CASE WHEN appl_type = \'N\' THEN 0 ELSE 1 END LIMIT 1').get(applNo)
    ) as Record<string, any> | undefined;

    if (!product) {
      throw new Error(`No product found for NDA ${ndaNumber}`);
    }

    const patents = db
      .prepare('SELECT * FROM patents WHERE appl_type = ? AND appl_no = ?')
      .all(product.appl_type, product.appl_no) as Array<Record<string, any>>;

    const exclusivity = db
      .prepare('SELECT * FROM exclusivity WHERE appl_type = ? AND appl_no = ?')
      .all(product.appl_type, product.appl_no) as Array<Record<string, any>>;

    return {
      application: {
        applNo: product.appl_no,
        applType: product.appl_type,
        tradeName: product.trade_name,
        ingredient: product.ingredient,
      },
      patents: patents.map((p) => ({
        id: p.id,
        applType: p.appl_type,
        applNo: p.appl_no,
        productNo: p.product_no,
        patentNo: p.patent_no,
        patentExpireDate: p.patent_expire_date,
        drugSubstanceFlag: p.drug_substance_flag,
        drugProductFlag: p.drug_product_flag,
        patentUseCode: p.patent_use_code,
        delistFlag: p.delist_flag,
        submissionDate: p.submission_date,
      })),
      exclusivity: exclusivity.map((e) => ({
        id: e.id,
        applType: e.appl_type,
        applNo: e.appl_no,
        productNo: e.product_no,
        exclusivityCode: e.exclusivity_code,
        exclusivityDate: e.exclusivity_date,
      })),
    };
  }

  /**
   * Analyze patent cliff for a drug.
   * Full-horizon LOE fields reflect the latest active patent/exclusivity chronologically;
   * returned `patents` and `exclusivity` arrays are filtered to `yearsAhead` when positive.
   */
  analyzePatentCliff(drugName: string, yearsAhead = 5): PatentCliffAnalysis {
    const searchResult = this.searchOrangeBook(drugName, false);

    if (searchResult.brandProducts.length === 0) {
      throw new Error(`No brand product found for ${drugName}`);
    }

    const normalized = drugName.trim().toUpperCase();
    const product =
      searchResult.brandProducts.find((p) => p.tradeName.toUpperCase() === normalized && p.rld === 'Yes') ||
      searchResult.brandProducts.find((p) => p.tradeName.toUpperCase() === normalized) ||
      searchResult.brandProducts.find((p) => p.rld === 'Yes') ||
      searchResult.brandProducts[0];

    const patentExclusivity = this.getPatentExclusivity(`${product.applType}${product.applNo}`);

    const now = new Date();
    const horizon = yearsAhead > 0
      ? new Date(now.getTime() + yearsAhead * 365.25 * 24 * 60 * 60 * 1000)
      : null;

    const isFuture = (dateStr: string): boolean => {
      const date = parseDate(dateStr);
      return date ? date > now : false;
    };

    const withinHorizon = (dateStr: string): boolean => {
      if (!horizon) return true;
      const date = parseDate(dateStr);
      return date ? date <= horizon : false;
    };

    const activePatents = patentExclusivity.patents
      .filter((p) => p.patentExpireDate && isFuture(p.patentExpireDate))
      .sort((a, b) => sortByDate(a.patentExpireDate, b.patentExpireDate));

    const activeExclusivities = patentExclusivity.exclusivity
      .filter((e) => e.exclusivityDate && isFuture(e.exclusivityDate))
      .sort((a, b) => sortByDate(a.exclusivityDate, b.exclusivityDate));

    const nextPatentExpiration = activePatents[0]?.patentExpireDate || null;
    const allPatentsExpire = activePatents[activePatents.length - 1]?.patentExpireDate || null;
    const exclusivityExpires = activeExclusivities[activeExclusivities.length - 1]?.exclusivityDate || null;

    // Generic entry is the chronologically LATEST of allPatentsExpire and exclusivityExpires
    const loeCandidates = [allPatentsExpire, exclusivityExpires].filter((d): d is string => Boolean(d));
    loeCandidates.sort(sortByDate);
    const genericEntryEstimate = loeCandidates[loeCandidates.length - 1] || null;

    const genericDate = genericEntryEstimate ? parseDate(genericEntryEstimate) : null;
    const yearsUntilLOE = genericDate
      ? Math.round(((genericDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24 * 365.25)) * 10) / 10
      : null;

    const windowPatents = activePatents.filter((p) => withinHorizon(p.patentExpireDate));
    const windowExclusivities = activeExclusivities.filter((e) => withinHorizon(e.exclusivityDate));

    return {
      drug: product.tradeName || product.ingredient,
      patentCliffAnalysis: {
        nextExpiration: nextPatentExpiration,
        allPatentsExpire,
        exclusivityExpires,
        genericEntryEstimate,
        yearsUntilLOE,
      },
      patents: windowPatents.map((p) => ({
        no: p.patentNo,
        expires: p.patentExpireDate,
        use: p.patentUseCode,
      })),
      exclusivity: windowExclusivities.map((e) => ({
        code: e.exclusivityCode,
        expires: e.exclusivityDate,
      })),
    };
  }

  private assertPurpleBookAvailable(): void {
    const meta = this.getMetadata();
    if (meta?.purpleBookStatus === 'unavailable') {
      throw new Error(
        'Purple Book data is currently unavailable because the last FDA download failed. Retry later to refresh.'
      );
    }
  }

  /**
   * Search Purple Book by drug name (matches proper name, proprietary name, applicant,
   * and reference product proper/proprietary names).
   */
  searchPurpleBook(drugName: string): PurpleBookSearchResult {
    this.assertPurpleBookAvailable();
    const db = this.getDb();
    const ftsQuery = sanitizeFtsQuery(drugName);
    if (!ftsQuery) {
      return { referenceProduct: null, biosimilars: [], totalCount: 0 };
    }

    const query = `
      SELECT b.* FROM biologics b
      JOIN biologics_fts fts ON b.id = fts.rowid
      WHERE biologics_fts MATCH ?
      ORDER BY b.biosimilar ASC, b.proprietary_name, b.proper_name
      LIMIT 200
    `;

    const rows = db.prepare(query).all(ftsQuery) as Array<Record<string, any>>;
    const converted = rows.map(convertBiologic);

    const referenceProduct = converted.find((b) => b.biosimilar === 'No') || null;
    const biosimilars = converted.filter((b) => b.biosimilar === 'Yes');

    return {
      referenceProduct,
      biosimilars,
      totalCount: converted.length,
    };
  }

  /**
   * Get biosimilar interchangeability information
   */
  getBiosimilarInterchangeability(referenceProductName: string): BiosimilarInterchangeabilityResult {
    const result = this.searchPurpleBook(referenceProductName);

    const interchangeableBiosimilars = result.biosimilars.filter((b) => b.interchangeable === 'Yes');
    const similarButNotInterchangeable = result.biosimilars.filter((b) => b.interchangeable === 'No');

    return {
      referenceProduct: result.referenceProduct?.proprietaryName || referenceProductName,
      interchangeableBiosimilars,
      similarButNotInterchangeable,
    };
  }

  getMetadata(): DatabaseMetadata | null {
    if (!this.db) {
      return null;
    }

    const rows = this.getDb()
      .prepare('SELECT key, value FROM metadata')
      .all() as Array<{ key: string; value: string }>;

    const metadata: Record<string, string> = {};
    for (const row of rows) {
      metadata[row.key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())] = row.value;
    }

    return metadata as unknown as DatabaseMetadata;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.dbIno = null;
      this.dbMtimeMs = null;
    }
  }
}

let instance: OrangePurpleBookService | null = null;

export function getOrangePurpleBookService(): OrangePurpleBookService {
  if (!instance) {
    instance = new OrangePurpleBookService();
  }
  return instance;
}
