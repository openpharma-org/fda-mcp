/**
 * Download Orange Book and Purple Book data from FDA
 */

import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'node:stream/promises';
import type { DownloadProgress } from '../../types/orange-purple-book/index.js';
import { logger } from '../../logging/index.js';

const ORANGE_BOOK_URL = 'https://www.fda.gov/media/76860/download';
const PURPLE_BOOK_DOWNLOADS_PAGE = 'https://purplebooksearch.fda.gov/downloads';
const PURPLE_BOOK_CSV_TEMPLATE =
  'https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/{year}/purplebook-search-{month}-data-download.csv';

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

const USER_AGENT = 'Mozilla/5.0 (compatible; fda-mcp-server/1.0)';

/**
 * Download file with progress tracking and safe stream cleanup
 */
export async function downloadWithProgress(
  url: string,
  outputPath: string,
  name: string,
  onProgress?: (progress: DownloadProgress) => void
): Promise<void> {
  logger.info(`Downloading ${name}...`, { url });

  const response = await axios.get(url, {
    responseType: 'stream',
    timeout: 60000,
    maxRedirects: 5,
    headers: { 'User-Agent': USER_AGENT },
    validateStatus: (status) => status === 200,
  });

  const contentType = String(response.headers['content-type'] || '').toLowerCase();
  if (name === 'Purple Book' && contentType.includes('text/html')) {
    response.data.destroy();
    throw new Error(`Invalid content type for Purple Book: ${contentType}`);
  }
  if (name === 'Orange Book' && contentType.includes('text/html')) {
    response.data.destroy();
    throw new Error(`Invalid content type for Orange Book: ${contentType}`);
  }

  const totalSize = parseInt(String(response.headers['content-length'] || '0'), 10);
  let downloadedSize = 0;
  let lastLoggedBucket = -1;

  response.data.on('data', (chunk: Buffer) => {
    downloadedSize += chunk.length;
    const percent = totalSize > 0 ? Math.min(100, Math.round((downloadedSize / totalSize) * 100)) : 0;

    if (onProgress) {
      onProgress({
        name,
        loaded: downloadedSize,
        total: totalSize,
        percent,
      });
    }

    const bucket = Math.floor(percent / 20);
    if (totalSize > 0 && bucket > lastLoggedBucket && bucket <= 5) {
      lastLoggedBucket = bucket;
      logger.info(`Downloading ${name}: ${percent}% (${(downloadedSize / 1024 / 1024).toFixed(1)} MB)`);
    }
  });

  const writer = fs.createWriteStream(outputPath);

  try {
    await pipeline(response.data, writer);
    logger.info(`${name} downloaded successfully`, {
      size: `${(downloadedSize / 1024 / 1024).toFixed(1)} MB`,
    });
  } catch (error) {
    try {
      if (fs.existsSync(outputPath)) {
        fs.unlinkSync(outputPath);
      }
    } catch {
      // Ignore cleanup error
    }
    throw error;
  }
}

/**
 * Download Orange Book ZIP file
 */
export async function downloadOrangeBook(
  outputPath: string,
  onProgress?: (progress: DownloadProgress) => void
): Promise<void> {
  await downloadWithProgress(ORANGE_BOOK_URL, outputPath, 'Orange Book', onProgress);
}

/**
 * Discover candidate Purple Book CSV URLs from FDA's downloads page, sorted newest-first
 */
export function extractPurpleBookCsvUrls(html: string): string[] {
  const regex = /https:\/\/[^\s"'<>]+?\/(\d{4})\/purplebook-search-([a-zA-Z]+)-data-download\.csv/gi;
  const seen = new Map<string, { url: string; year: number; month: number }>();

  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const url = match[0];
    const year = parseInt(match[1], 10);
    const monthIdx = MONTHS.indexOf(match[2].toLowerCase());
    if (monthIdx === -1) continue;
    const key = `${year}-${monthIdx}`;
    if (!seen.has(key)) {
      seen.set(key, { url, year, month: monthIdx });
    }
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.year - a.year) || (b.month - a.month))
    .map((entry) => entry.url);
}

/**
 * Download Purple Book CSV file.
 * First discovers the newest CSV from FDA's downloads page; falls back to probing
 * recent months on accessdata.fda.gov with capitalized and lowercase month names.
 */
export async function downloadPurpleBook(
  outputPath: string,
  onProgress?: (progress: DownloadProgress) => void
): Promise<string> {
  let candidateUrls: string[] = [];

  try {
    const pageResp = await axios.get<string>(PURPLE_BOOK_DOWNLOADS_PAGE, {
      timeout: 20000,
      headers: { 'User-Agent': USER_AGENT },
      validateStatus: (status) => status === 200,
    });
    candidateUrls = extractPurpleBookCsvUrls(pageResp.data).slice(0, 6);
  } catch (error) {
    logger.warn('Could not scrape Purple Book downloads page; falling back to URL probe', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (candidateUrls.length === 0) {
    const now = new Date();
    for (let offset = 0; offset < 6; offset++) {
      const d = new Date(now.getFullYear(), now.getMonth() - offset, 1);
      const year = String(d.getFullYear());
      const lower = MONTHS[d.getMonth()];
      const cap = lower.charAt(0).toUpperCase() + lower.slice(1);
      candidateUrls.push(
        PURPLE_BOOK_CSV_TEMPLATE.replace('{year}', year).replace('{month}', cap),
        PURPLE_BOOK_CSV_TEMPLATE.replace('{year}', year).replace('{month}', lower)
      );
    }
  }

  let lastError: Error | null = null;
  for (const url of candidateUrls) {
    try {
      await downloadWithProgress(url, outputPath, 'Purple Book', onProgress);
      return url;
    } catch (error) {
      lastError = error as Error;
    }
  }

  throw new Error(
    `Failed to download Purple Book CSV from FDA. Last error: ${lastError?.message || 'unknown'}`
  );
}

/**
 * Download Orange Book (required) and Purple Book (best-effort) files
 */
export async function downloadAll(
  dataDir: string,
  onProgress?: (progress: DownloadProgress) => void
): Promise<{ orangeBookPath: string; purpleBookPath: string | null }> {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const orangeBookPath = path.join(dataDir, 'orange-book.zip');
  const purpleBookPath = path.join(dataDir, 'purple-book.csv');

  logger.info('Downloading Orange/Purple Book data...');

  await downloadOrangeBook(orangeBookPath, onProgress);

  let resolvedPurplePath: string | null = null;
  try {
    await downloadPurpleBook(purpleBookPath, onProgress);
    resolvedPurplePath = purpleBookPath;
  } catch (error) {
    logger.warn('Purple Book download failed; continuing with Orange Book only', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { orangeBookPath, purpleBookPath: resolvedPurplePath };
}
