/**
 * Parse FDA Purple Book CSV file (RFC 4180)
 */

import fs from 'fs';
import type { PurpleBookBiologic } from '../../types/orange-purple-book/index.js';
import { logger } from '../../logging/index.js';

/**
 * RFC 4180 CSV parser handling quoted fields, escaped quotes, and embedded newlines
 */
export function parseCsv(text: string): string[][] {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') {
        i++;
      }
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  return rows;
}

function normalizeHeader(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function getColumn(row: string[], indexMap: Map<string, number>, ...aliases: string[]): string {
  for (const alias of aliases) {
    const idx = indexMap.get(normalizeHeader(alias));
    if (idx !== undefined && idx < row.length) {
      const value = row[idx]?.trim() || '';
      if (value) return value;
    }
  }
  return '';
}

/**
 * Parse Purple Book CSV content into biologic records.
 * FDA monthly CSVs contain a top "Monthly Historical Data Changes" section followed by
 * the full Purple Book database table, both sharing the `N/R/U,Applicant,BLA Number,...`
 * header prefix. Always select the FINAL matching header row.
 */
export function parsePurpleBookCsvText(csvText: string): PurpleBookBiologic[] {
  const rows = parseCsv(csvText);

  let headerRowIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    const normalized = rows[i].map(normalizeHeader);
    if (normalized.includes('bla number') && normalized.includes('proprietary name')) {
      headerRowIdx = i;
    }
  }

  if (headerRowIdx === -1) {
    throw new Error('Purple Book CSV is missing expected header row (BLA Number, Proprietary Name)');
  }

  const headerRow = rows[headerRowIdx];
  const indexMap = new Map<string, number>();
  headerRow.forEach((col, idx) => {
    const norm = normalizeHeader(col);
    if (norm && !indexMap.has(norm)) {
      indexMap.set(norm, idx);
    }
  });

  const biologics: PurpleBookBiologic[] = [];

  for (let i = headerRowIdx + 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.length < 4) continue;

    const blaNumber = getColumn(row, indexMap, 'BLA Number');
    if (!blaNumber || blaNumber.toLowerCase() === 'bla number') continue;

    const applicant = getColumn(row, indexMap, 'Applicant');
    const proprietaryName = getColumn(row, indexMap, 'Proprietary Name');
    const properName = getColumn(row, indexMap, 'Proper Name');
    const licenseType = getColumn(row, indexMap, 'License Type', 'BLA Type');
    const strength = getColumn(row, indexMap, 'Strength');
    const dosageForm = getColumn(row, indexMap, 'Dosage Form');
    const routeOfAdmin = getColumn(row, indexMap, 'Route of Administration');
    const productPresentation = getColumn(row, indexMap, 'Product Presentation');
    const marketingStatus = getColumn(row, indexMap, 'Marketing Status');
    const licensureStatus = getColumn(row, indexMap, 'Licensure', 'Licensure Status');
    const approvalDate = getColumn(row, indexMap, 'Approval Date');
    const interApprovalDate = getColumn(row, indexMap, 'Inter. Approval Date', 'Interchangeable Approval Date');
    const refProductProperName = getColumn(row, indexMap, 'Ref. Product Proper Name', 'Reference Product Proper Name');
    const refProductProprietaryName = getColumn(
      row,
      indexMap,
      'Ref. Product Proprietary Name',
      'Reference Product Proprietary Name'
    );
    const productNumber = getColumn(row, indexMap, 'Product Number');
    const dateOfFirstLicensure = getColumn(row, indexMap, 'Date of First Licensure');
    const exclusivityExpDate = getColumn(row, indexMap, 'Exclusivity Expiration Date');
    const firstInterchangeableExclusivity = getColumn(
      row,
      indexMap,
      'First Interchangeable Exclusivity Exp. Date',
      'First Interchangeable Exclusivity'
    );
    const orphanExclusivity = getColumn(row, indexMap, 'Orphan Exclusivity Exp. Date', 'Orphan Exclusivity');

    const licenseLower = licenseType.toLowerCase();
    const hasRefProduct =
      (refProductProperName !== '' && refProductProperName.toUpperCase() !== 'N/A') ||
      (refProductProprietaryName !== '' && refProductProprietaryName.toUpperCase() !== 'N/A');

    const isInterchangeable =
      licenseLower.includes('interchangeable') ||
      (interApprovalDate !== '' && interApprovalDate.toUpperCase() !== 'N/A') ||
      (firstInterchangeableExclusivity !== '' && firstInterchangeableExclusivity.toUpperCase() !== 'N/A');

    const isBiosimilar =
      isInterchangeable ||
      licenseLower.includes('351(k)') ||
      licenseLower.includes('biosimilar') ||
      hasRefProduct;

    biologics.push({
      blaNumber,
      productNumber,
      productPresentation,
      licenseType,
      properName,
      proprietaryName,
      dateOfLicensure: dateOfFirstLicensure || approvalDate,
      licensureStatus,
      marketingStatus,
      applicant,
      applicantFullName: applicant,
      strength,
      dosageForm,
      routeOfAdministration: routeOfAdmin,
      referenceProduct: '',
      referenceProductProperName: refProductProperName.toUpperCase() === 'N/A' ? '' : refProductProperName,
      referenceProductProprietaryName:
        refProductProprietaryName.toUpperCase() === 'N/A' ? '' : refProductProprietaryName,
      biosimilar: isBiosimilar ? 'Yes' : 'No',
      interchangeable: isInterchangeable ? 'Yes' : 'No',
      interchangeableDate: interApprovalDate || firstInterchangeableExclusivity,
      exclusivityExpirationDate: exclusivityExpDate,
      orphanExclusivity,
      pediatricExclusivity: '',
    });
  }

  if (biologics.length === 0) {
    throw new Error('Purple Book CSV parsed zero biologic records');
  }

  logger.info(`Parsed ${biologics.length} biologics from Purple Book CSV`);
  return biologics;
}

/**
 * Parse Purple Book CSV file from disk
 */
export function parsePurpleBook(csvPath: string): PurpleBookBiologic[] {
  logger.info('Parsing Purple Book CSV file...', { csvPath });
  const text = fs.readFileSync(csvPath, 'utf8');
  return parsePurpleBookCsvText(text);
}
