import {
  DEFAULT_BSB_SERVER,
  httpGet,
  storeDelete,
  storeRead,
  storeWrite,
  type Logger,
  type PluginConfig,
} from '../loon/runtime.js';
import { DEFAULT_BSB_CATEGORIES } from './categories.js';

export interface SkipSegment {
  start: number;
  end: number;
  category: string;
  uuid?: string;
  videoDuration?: number;
}

const CACHE_STORE_KEY = 'bsb:cache:v1';
const MAX_CACHE_ENTRIES = 30;
const CACHE_TTL_MS = 10 * 60 * 1000;
const ERROR_COOLDOWN_MS = 30 * 1000;
export const BSB_TIMEOUT_MS = 3000;
export const BSB_DM_PREFETCH_TIMEOUT_MS = 1500;
export const BSB_DM_RESPONSE_TIMEOUT_MS = 2000;

interface CacheEntry {
  segments: SkipSegment[];
  ts: number;
  /** When set, entry is a short-lived negative cache after network/5xx error */
  errUntil?: number;
}

type CacheMap = Record<string, CacheEntry>;

export function normalizeBsbServer(raw: string | undefined | null): string {
  if (typeof raw !== 'string') {
    return DEFAULT_BSB_SERVER;
  }
  let candidate = raw.trim();
  if (!candidate) {
    return DEFAULT_BSB_SERVER;
  }

  // Reject non-http(s) schemes explicitly (e.g., javascript:, file:, ftp:)
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(candidate);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return DEFAULT_BSB_SERVER;
    }
    if (!/^https?:\/\//i.test(candidate)) {
      return DEFAULT_BSB_SERVER;
    }
  } else {
    candidate = `https://${candidate}`;
  }

  const parsed = /^(https?):\/\/([^/\s?#]+)(\/[^\s?#]*)?$/i.exec(candidate);
  if (!parsed) {
    return DEFAULT_BSB_SERVER;
  }

  const protocol = parsed[1]!.toLowerCase();
  const host = parsed[2]!;
  const pathPart = (parsed[3] ?? '').replace(/\/+$/, '');
  if (!host || host.includes('@')) {
    return DEFAULT_BSB_SERVER;
  }

  return `${protocol}://${host}${pathPart}`;
}

export function buildSkipSegmentsUrl(
  serverRaw: string,
  bvid: string,
  categories: readonly string[]
): string {
  const base = normalizeBsbServer(serverRaw);
  const cats = categories.length > 0 ? categories : DEFAULT_BSB_CATEGORIES;
  return `${base}/api/skipSegments?videoID=${encodeURIComponent(bvid)}&categories=${encodeURIComponent(
    JSON.stringify(cats)
  )}`;
}

export function parseAndMergeSegments(rawBody: string, requestCid?: string): SkipSegment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }

  const reqCidStr = requestCid && requestCid !== '0' ? String(requestCid) : '';
  const valid: SkipSegment[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.actionType !== 'skip') continue;

    if (!Array.isArray(rec.segment) || rec.segment.length < 2) continue;
    const start = Number(rec.segment[0]);
    const end = Number(rec.segment[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 1) {
      continue;
    }

    const itemCidRaw = rec.cid;
    const itemCidStr =
      itemCidRaw !== undefined && itemCidRaw !== null && String(itemCidRaw) !== '0'
        ? String(itemCidRaw).trim()
        : '';
    if (reqCidStr && itemCidStr && itemCidStr !== reqCidStr) {
      continue;
    }

    const seg: SkipSegment = {
      start,
      end,
      category: typeof rec.category === 'string' && rec.category ? rec.category : 'sponsor',
      uuid: typeof rec.UUID === 'string' ? rec.UUID : undefined,
    };
    const rawDuration = Number(rec.videoDuration);
    if (Number.isFinite(rawDuration) && rawDuration > 0) {
      seg.videoDuration = rawDuration;
    }
    valid.push(seg);
  }

  if (valid.length <= 1) {
    return valid;
  }

  valid.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: SkipSegment[] = [];
  for (const seg of valid) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...seg });
      continue;
    }

    if (seg.category === prev.category && seg.start <= prev.end) {
      if (seg.end > prev.end) {
        prev.end = seg.end;
      }
      if (
        seg.videoDuration !== undefined &&
        (prev.videoDuration === undefined || seg.videoDuration > prev.videoDuration)
      ) {
        prev.videoDuration = seg.videoDuration;
      }
      continue;
    }

    if (seg.start >= prev.end) {
      merged.push({ ...seg });
      continue;
    }

    // Different category with partial overlap: preserve previous segment's boundary and clip
    // the later segment's start so neither category is swallowed and intervals remain ordered
    // and strictly non-overlapping.
    const clippedStart = prev.end;
    if (seg.end - clippedStart >= 1) {
      merged.push({ ...seg, start: clippedStart });
    } else if (
      seg.videoDuration !== undefined &&
      (prev.videoDuration === undefined || seg.videoDuration > prev.videoDuration)
    ) {
      prev.videoDuration = seg.videoDuration;
    }
  }
  return merged;
}

function makeCacheKey(server: string, categories: readonly string[], bvid: string, cid: string): string {
  return `${server}|${categories.join(',')}|${bvid}|${cid}`;
}

function readCacheMap(now: number): CacheMap {
  const raw = storeRead(CACHE_STORE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: CacheMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const entry = v as CacheEntry;
      if (!Array.isArray(entry.segments) || typeof entry.ts !== 'number') continue;
      if (typeof entry.errUntil === 'number') {
        if (Number.isFinite(entry.errUntil) && now < entry.errUntil && entry.errUntil - now <= ERROR_COOLDOWN_MS + 5000) {
          out[k] = entry;
        }
        continue;
      }
      if (now - entry.ts < CACHE_TTL_MS) {
        out[k] = entry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeCacheMap(map: CacheMap): void {
  const entries = Object.entries(map);
  if (entries.length === 0) {
    storeDelete(CACHE_STORE_KEY);
    return;
  }
  if (entries.length > MAX_CACHE_ENTRIES) {
    entries.sort((a, b) => a[1].ts - b[1].ts);
    const trimmed = entries.slice(entries.length - MAX_CACHE_ENTRIES);
    const bounded: CacheMap = {};
    for (const [k, v] of trimmed) {
      bounded[k] = v;
    }
    storeWrite(CACHE_STORE_KEY, JSON.stringify(bounded));
    return;
  }
  storeWrite(CACHE_STORE_KEY, JSON.stringify(map));
}

export function readCachedSegments(
  serverRaw: string,
  categories: readonly string[],
  bvid: string,
  cid: string,
  now = Date.now()
): SkipSegment[] | null {
  const server = normalizeBsbServer(serverRaw);
  const key = makeCacheKey(server, categories, bvid, cid);
  const map = readCacheMap(now);
  const entry = map[key];
  if (!entry) return null;
  // Do NOT extend TTL on short-lived error cooldown entries
  if (entry.errUntil === undefined) {
    entry.ts = now;
    writeCacheMap(map);
  }
  return entry.segments;
}

export function writeCachedSegments(
  serverRaw: string,
  categories: readonly string[],
  bvid: string,
  cid: string,
  segments: SkipSegment[],
  now = Date.now()
): void {
  const server = normalizeBsbServer(serverRaw);
  const key = makeCacheKey(server, categories, bvid, cid);
  const map = readCacheMap(now);
  map[key] = { segments, ts: now };
  writeCacheMap(map);
}

function writeErrorCooldown(
  serverRaw: string,
  categories: readonly string[],
  bvid: string,
  cid: string,
  now: number
): void {
  const server = normalizeBsbServer(serverRaw);
  const key = makeCacheKey(server, categories, bvid, cid);
  const map = readCacheMap(now);
  map[key] = { segments: [], ts: now, errUntil: now + ERROR_COOLDOWN_MS };
  writeCacheMap(map);
}

export async function fetchSegmentsForVideo(
  config: PluginConfig,
  bvid: string,
  cid: string,
  logger: Logger,
  now = Date.now(),
  timeoutMs = BSB_TIMEOUT_MS
): Promise<SkipSegment[]> {
  const cached = readCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, now);
  if (cached !== null) {
    logger.debug(`SponsorBlock cache hit for ${bvid} (cid=${cid}): ${cached.length} segments`);
    return cached;
  }

  const url = buildSkipSegmentsUrl(config.bsbServer, bvid, config.bsbCategories);
  logger.debug(`Fetching SponsorBlock segments: ${url}`);
  const res = await httpGet(url, { Accept: 'application/json' }, timeoutMs);

  if (res.error) {
    logger.warn(`SponsorBlock fetch failed for ${bvid}:`, res.error);
    writeErrorCooldown(config.bsbServer, config.bsbCategories, bvid, cid, now);
    return [];
  }

  if (res.status === 404) {
    writeCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, [], now);
    logger.debug(`SponsorBlock no segments (404) for ${bvid}`);
    return [];
  }

  if (res.status !== 200) {
    logger.warn(`SponsorBlock unexpected HTTP ${res.status} for ${bvid}`);
    if (res.status === 0 || res.status >= 500 || res.status === 429) {
      writeErrorCooldown(config.bsbServer, config.bsbCategories, bvid, cid, now);
    }
    return [];
  }

  const segments = parseAndMergeSegments(res.body, cid);
  writeCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, segments, now);
  logger.info(`SponsorBlock fetched ${segments.length} segment(s) for ${bvid} (cid=${cid})`);
  return segments;
}
