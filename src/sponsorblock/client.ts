import {
  DEFAULT_BSB_SERVER,
  httpGet,
  storeRead,
  storeWrite,
  type Logger,
  type PluginConfig,
} from '../loon/runtime.js';

export interface SkipSegment {
  start: number;
  end: number;
  category: string;
  uuid?: string;
}

export interface LatestRequestContext {
  bvid: string;
  aid: string;
  cid: string;
  segmentIndex?: number;
  ts: number;
}

export type LatestContextKind = 'viewprogress' | 'dmseg';

const CACHE_STORE_KEY = 'bsb:cache:v1';
const LATEST_PREFIX = 'bsb:latest:';
const MAX_CACHE_ENTRIES = 30;
const CACHE_TTL_MS = 10 * 60 * 1000;
const LATEST_TTL_MS = 15 * 1000;
const BSB_TIMEOUT_MS = 3000;

interface CacheEntry {
  segments: SkipSegment[];
  ts: number;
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

  // Validate syntax without relying exclusively on DOM URL globals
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
  const cats = categories.length > 0 ? categories : ['sponsor'];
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

    valid.push({
      start,
      end,
      category: typeof rec.category === 'string' && rec.category ? rec.category : 'sponsor',
      uuid: typeof rec.UUID === 'string' ? rec.UUID : undefined,
    });
  }

  if (valid.length <= 1) {
    return valid;
  }

  valid.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: SkipSegment[] = [];
  for (const seg of valid) {
    const prev = merged[merged.length - 1];
    if (prev && seg.start <= prev.end) {
      if (seg.end > prev.end) {
        prev.end = seg.end;
      }
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

function makeCacheKey(server: string, categories: readonly string[], bvid: string, cid: string): string {
  return `${server}|${categories.join(',')}|${bvid}|${cid || '0'}`;
}

function readCacheMap(now: number): CacheMap {
  const raw = storeRead(CACHE_STORE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: CacheMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === 'object' &&
        Array.isArray((v as CacheEntry).segments) &&
        typeof (v as CacheEntry).ts === 'number' &&
        now - (v as CacheEntry).ts < CACHE_TTL_MS
      ) {
        out[k] = v as CacheEntry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeCacheMap(map: CacheMap): void {
  const entries = Object.entries(map);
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
  // Touch LRU timestamp on read
  entry.ts = now;
  writeCacheMap(map);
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

export function writeLatestContext(kind: LatestContextKind, ctx: LatestRequestContext): void {
  storeWrite(`${LATEST_PREFIX}${kind}`, JSON.stringify(ctx));
}

export function readLatestContext(
  kind: LatestContextKind,
  now = Date.now()
): LatestRequestContext | null {
  const raw = storeRead(`${LATEST_PREFIX}${kind}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LatestRequestContext>;
    if (
      typeof parsed.bvid !== 'string' ||
      typeof parsed.cid !== 'string' ||
      typeof parsed.ts !== 'number'
    ) {
      return null;
    }
    if (now - parsed.ts >= LATEST_TTL_MS) {
      return null;
    }
    return {
      bvid: parsed.bvid,
      aid: typeof parsed.aid === 'string' ? parsed.aid : '0',
      cid: parsed.cid,
      segmentIndex: typeof parsed.segmentIndex === 'number' ? parsed.segmentIndex : undefined,
      ts: parsed.ts,
    };
  } catch {
    return null;
  }
}

export async function fetchSegmentsForVideo(
  config: PluginConfig,
  bvid: string,
  cid: string,
  logger: Logger,
  now = Date.now()
): Promise<SkipSegment[]> {
  const cached = readCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, now);
  if (cached !== null) {
    logger.debug(`SponsorBlock cache hit for ${bvid} (cid=${cid}): ${cached.length} segments`);
    return cached;
  }

  const url = buildSkipSegmentsUrl(config.bsbServer, bvid, config.bsbCategories);
  logger.debug(`Fetching SponsorBlock segments: ${url}`);
  const res = await httpGet(url, { Accept: 'application/json' }, BSB_TIMEOUT_MS);

  if (res.error) {
    logger.warn(`SponsorBlock fetch failed for ${bvid}:`, res.error);
    return [];
  }

  if (res.status === 404) {
    writeCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, [], now);
    logger.debug(`SponsorBlock no segments (404) for ${bvid}`);
    return [];
  }

  if (res.status !== 200) {
    logger.warn(`SponsorBlock unexpected HTTP ${res.status} for ${bvid}`);
    return [];
  }

  const segments = parseAndMergeSegments(res.body, cid);
  writeCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, segments, now);
  logger.info(`SponsorBlock fetched ${segments.length} segment(s) for ${bvid} (cid=${cid})`);
  return segments;
}
