/**
 * Byte-bounded O(1) LRU in-memory cache service for FDA MCP Server
 */

import { logger } from '../logging/index.js';
import { DEFAULT_CACHE_KEYS } from '../config/defaults.js';

export interface CacheEntry<T = any> {
  value: T;
  timestamp: number;
  ttl: number;
  hits: number;
  byteSize: number;
}

export interface CacheStats {
  size: number;
  maxSize: number;
  currentBytes: number;
  maxBytes: number;
  maxEntryBytes: number;
  hits: number;
  misses: number;
  hitRate: number;
  evictions: number;
  oversizedSkips: number;
  utilizationPercent?: number;
  byteUtilizationPercent?: number;
  memoryPressure?: 'low' | 'medium' | 'high';
}

export interface CacheOptions {
  maxSize?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
  defaultTtl?: number;
  cleanupInterval?: number;
}

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024; // 32 MB
const DEFAULT_MAX_ENTRY_BYTES = 4 * 1024 * 1024; // 4 MB

function estimateByteSize(value: unknown): number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8');
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized ? Buffer.byteLength(serialized, 'utf8') : 0;
  } catch {
    return 1024;
  }
}

export class CacheService {
  private static instance: CacheService;
  private cache: Map<string, CacheEntry>;
  private currentBytes: number;
  private maxSize: number;
  private maxBytes: number;
  private maxEntryBytes: number;
  private defaultTtl: number;
  private cleanupInterval: number;
  private cleanupTimer?: NodeJS.Timeout;
  private stats: {
    hits: number;
    misses: number;
    evictions: number;
    oversizedSkips: number;
  };

  private constructor(options: CacheOptions = {}) {
    this.cache = new Map();
    this.currentBytes = 0;
    this.maxSize = options.maxSize ?? 1000;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.defaultTtl = options.defaultTtl ?? 300000; // 5 minutes
    this.cleanupInterval = options.cleanupInterval ?? 60000; // 1 minute
    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      oversizedSkips: 0
    };

    this.startCleanupTimer();
  }

  public static getInstance(options?: CacheOptions): CacheService {
    if (!CacheService.instance) {
      CacheService.instance = new CacheService(options);
    }
    return CacheService.instance;
  }

  private startCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }

    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, this.cleanupInterval);
    this.cleanupTimer.unref();
  }

  private removeEntry(key: string): CacheEntry | undefined {
    const entry = this.cache.get(key);
    if (entry) {
      this.cache.delete(key);
      this.currentBytes = Math.max(0, this.currentBytes - entry.byteSize);
    }
    return entry;
  }

  private cleanup(): void {
    const now = Date.now();
    const initialSize = this.cache.size;
    let expired = 0;

    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.timestamp >= entry.ttl) {
        this.removeEntry(key);
        expired++;
      }
    }

    if (expired > 0) {
      logger.debug(`Cache cleanup: removed ${expired} expired entries`, {
        expired,
        remaining: this.cache.size,
        currentBytes: this.currentBytes,
        initialSize
      }, {
        component: 'CACHE'
      });
    }
  }

  /**
   * O(1) LRU eviction using Map insertion order (oldest entry is always first)
   */
  private evictLeastRecentlyUsed(): boolean {
    const oldestKey = this.cache.keys().next().value as string | undefined;
    if (oldestKey === undefined) {
      return false;
    }

    const entry = this.removeEntry(oldestKey);
    this.stats.evictions++;

    logger.debug('Cache eviction: removed LRU entry', {
      key: oldestKey,
      byteSize: entry?.byteSize || 0,
      hits: entry?.hits || 0
    }, {
      component: 'CACHE'
    });
    return true;
  }

  public set<T>(key: string, value: T, ttl?: number, requestId?: string): void {
    // Handle disabled cache capacity explicitly
    if (this.maxSize <= 0 || this.maxBytes <= 0 || this.maxEntryBytes <= 0) {
      return;
    }

    const effectiveTtl = ttl ?? this.defaultTtl;
    if (effectiveTtl <= 0) {
      this.removeEntry(key);
      return;
    }

    const byteSize = estimateByteSize(value);

    // Skip caching single entries that exceed maxEntryBytes or maxBytes
    if (byteSize > this.maxEntryBytes || byteSize > this.maxBytes) {
      this.stats.oversizedSkips++;
      logger.debug('Cache skip: entry exceeds byte limit', {
        key,
        byteSize,
        maxEntryBytes: this.maxEntryBytes,
        maxBytes: this.maxBytes
      }, {
        component: 'CACHE',
        requestId
      });
      return;
    }

    // Remove existing key first so byte accounting and LRU position are accurate
    if (this.cache.has(key)) {
      this.removeEntry(key);
    }

    // Evict LRU entries until both entry-count and byte-size budgets fit
    while (
      this.cache.size > 0 &&
      (this.cache.size >= this.maxSize || this.currentBytes + byteSize > this.maxBytes)
    ) {
      if (!this.evictLeastRecentlyUsed()) {
        break;
      }
    }

    const entry: CacheEntry<T> = {
      value,
      timestamp: Date.now(),
      ttl: effectiveTtl,
      hits: 0,
      byteSize
    };

    this.cache.set(key, entry);
    this.currentBytes += byteSize;

    logger.debug('Cache set', {
      key,
      ttl: entry.ttl,
      byteSize,
      size: this.cache.size,
      currentBytes: this.currentBytes,
      maxBytes: this.maxBytes
    }, {
      component: 'CACHE',
      requestId
    });
  }

  public get<T>(key: string, requestId?: string): T | undefined {
    const entry = this.cache.get(key);

    if (!entry) {
      this.stats.misses++;
      logger.cacheMiss(key, requestId);
      return undefined;
    }

    // Check absolute TTL expiration (hits do not extend TTL)
    const now = Date.now();
    if (now - entry.timestamp >= entry.ttl) {
      this.removeEntry(key);
      this.stats.misses++;
      logger.cacheMiss(key, requestId);
      return undefined;
    }

    // Promote to most-recently-used in O(1) via Map re-insertion
    entry.hits++;
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.stats.hits++;

    logger.cacheHit(key, requestId);
    return entry.value;
  }

  public has(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) {
      return false;
    }

    const now = Date.now();
    if (now - entry.timestamp >= entry.ttl) {
      this.removeEntry(key);
      return false;
    }

    return true;
  }

  public delete(key: string, requestId?: string): boolean {
    const existed = this.removeEntry(key) !== undefined;

    if (existed) {
      logger.debug('Cache delete', { key }, {
        component: 'CACHE',
        requestId
      });
    }

    return existed;
  }

  public clear(requestId?: string): void {
    const size = this.cache.size;
    this.cache.clear();
    this.currentBytes = 0;
    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      oversizedSkips: 0
    };

    logger.info('Cache cleared', { previousSize: size }, {
      component: 'CACHE',
      requestId
    });
  }

  public getStats(): CacheStats {
    const totalRequests = this.stats.hits + this.stats.misses;
    const utilization = this.getCacheUtilization();

    return {
      size: this.cache.size,
      maxSize: this.maxSize,
      currentBytes: this.currentBytes,
      maxBytes: this.maxBytes,
      maxEntryBytes: this.maxEntryBytes,
      hits: this.stats.hits,
      misses: this.stats.misses,
      hitRate: totalRequests > 0 ? this.stats.hits / totalRequests : 0,
      evictions: this.stats.evictions,
      oversizedSkips: this.stats.oversizedSkips,
      utilizationPercent: utilization.utilizationPercent,
      byteUtilizationPercent: utilization.byteUtilizationPercent,
      memoryPressure: utilization.memoryPressure
    };
  }

  public getKeys(): string[] {
    return Array.from(this.cache.keys());
  }

  public getEntries(): Array<[string, CacheEntry]> {
    return Array.from(this.cache.entries());
  }

  public setMaxSize(maxSize: number): void {
    this.maxSize = Math.max(0, Math.floor(maxSize));
    while (this.cache.size > this.maxSize) {
      if (!this.evictLeastRecentlyUsed()) break;
    }
  }

  public setMaxBytes(maxBytes: number): void {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
    while (this.currentBytes > this.maxBytes && this.cache.size > 0) {
      if (!this.evictLeastRecentlyUsed()) break;
    }
  }

  public setMaxEntryBytes(maxEntryBytes: number): void {
    this.maxEntryBytes = Math.max(0, Math.floor(maxEntryBytes));
  }

  public setDefaultTtl(ttl: number): void {
    this.defaultTtl = ttl;
  }

  public getCacheUtilization(): {
    currentSize: number;
    maxSize: number;
    currentBytes: number;
    maxBytes: number;
    utilizationPercent: number;
    byteUtilizationPercent: number;
    memoryPressure: 'low' | 'medium' | 'high';
  } {
    const currentSize = this.cache.size;
    const utilizationPercent = this.maxSize > 0 ? (currentSize / this.maxSize) * 100 : 0;
    const byteUtilizationPercent = this.maxBytes > 0 ? (this.currentBytes / this.maxBytes) * 100 : 0;
    const peakPercent = Math.max(utilizationPercent, byteUtilizationPercent);

    let memoryPressure: 'low' | 'medium' | 'high' = 'low';
    if (peakPercent >= 90) {
      memoryPressure = 'high';
    } else if (peakPercent >= 70) {
      memoryPressure = 'medium';
    }

    return {
      currentSize,
      maxSize: this.maxSize,
      currentBytes: this.currentBytes,
      maxBytes: this.maxBytes,
      utilizationPercent: Math.round(utilizationPercent),
      byteUtilizationPercent: Math.round(byteUtilizationPercent),
      memoryPressure
    };
  }

  // Convenience methods for different cache types
  public setDrugSearch(searchTerm: string, searchType: string, data: any, requestId?: string): void {
    const key = `${DEFAULT_CACHE_KEYS.drug_search}${searchType}:${searchTerm}`;
    this.set(key, data, undefined, requestId);
  }

  public getDrugSearch(searchTerm: string, searchType: string, requestId?: string): any {
    const key = `${DEFAULT_CACHE_KEYS.drug_search}${searchType}:${searchTerm}`;
    return this.get(key, requestId);
  }

  public setDeviceSearch(searchTerm: string, searchType: string, data: any, requestId?: string): void {
    const key = `${DEFAULT_CACHE_KEYS.device_search}${searchType}:${searchTerm}`;
    this.set(key, data, undefined, requestId);
  }

  public getDeviceSearch(searchTerm: string, searchType: string, requestId?: string): any {
    const key = `${DEFAULT_CACHE_KEYS.device_search}${searchType}:${searchTerm}`;
    return this.get(key, requestId);
  }

  public setPromptResult(promptName: string, params: any, result: any, requestId?: string): void {
    const paramsHash = this.hashParams(params);
    const key = `${DEFAULT_CACHE_KEYS.prompt_result}${promptName}:${paramsHash}`;
    this.set(key, result, undefined, requestId);
  }

  public getPromptResult(promptName: string, params: any, requestId?: string): any {
    const paramsHash = this.hashParams(params);
    const key = `${DEFAULT_CACHE_KEYS.prompt_result}${promptName}:${paramsHash}`;
    return this.get(key, requestId);
  }

  public setToolResult(toolName: string, params: any, result: any, requestId?: string): void {
    const paramsHash = this.hashParams(params);
    const key = `${DEFAULT_CACHE_KEYS.tool_result}${toolName}:${paramsHash}`;
    this.set(key, result, undefined, requestId);
  }

  public getToolResult(toolName: string, params: any, requestId?: string): any {
    const paramsHash = this.hashParams(params);
    const key = `${DEFAULT_CACHE_KEYS.tool_result}${toolName}:${paramsHash}`;
    return this.get(key, requestId);
  }

  private hashParams(params: any): string {
    const str = JSON.stringify(params, Object.keys(params).sort());
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
  }

  public dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    this.clear();
  }
}

export const cacheService = CacheService.getInstance();
