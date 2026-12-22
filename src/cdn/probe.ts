import {
  httpGet,
  storeDelete,
  storeRead,
  storeWrite,
  type CdnPreference,
  type Logger,
  type PluginConfig,
} from '../loon/runtime.js';
import { isHostSwappableUposUrl, isValidTargetUposHost, swapUposHost } from './optimizer.js';

export const CDN_CACHE_STORE_KEY = 'bili:cdn:best:v1';
export const CDN_PROBE_TIMEOUT_MS = 1200;
export const CDN_FAIL_COOLDOWN_MS = 2 * 60 * 1000;
const MAX_RANKED_HOSTS = 4;

/**
 * Live-verified official domestic Bilibili UPOS mirror CDN nodes spanning
 * AliCloud, Tencent COS, Huawei Cloud (non-redirecting edges), and Baidu BOS.
 */
export const DEFAULT_AUTO_CDN_CANDIDATES: readonly string[] = [
  'upos-sz-mirrorali.bilivideo.com',
  'upos-sz-mirroralib.bilivideo.com',
  'upos-sz-mirrorcos.bilivideo.com',
  'upos-sz-mirrorcosb.bilivideo.com',
  'upos-sz-mirrorhwb.bilivideo.com',
  'upos-sz-mirror08c.bilivideo.com',
  'upos-sz-mirror08h.bilivideo.com',
  'upos-sz-mirrorbos.bilivideo.com',
];

export const CDN_PREFERENCE_HOSTS: Readonly<Record<Exclude<CdnPreference, 'auto'>, readonly string[]>> = {
  ali: ['upos-sz-mirrorali.bilivideo.com', 'upos-sz-mirroralib.bilivideo.com'],
  cos: [
    'upos-sz-mirrorcos.bilivideo.com',
    'upos-sz-mirrorcosb.bilivideo.com',
    'upos-sz-mirrorcoso1.bilivideo.com',
  ],
  hw: [
    'upos-sz-mirrorhwb.bilivideo.com',
    'upos-sz-mirror08c.bilivideo.com',
    'upos-sz-mirror08h.bilivideo.com',
  ],
  bos: ['upos-sz-mirrorbos.bilivideo.com', 'upos-sz-mirrorbd.bilivideo.com'],
  aliov: ['upos-sz-mirroraliov.bilivideo.com', 'upos-sz-mirrorali.bilivideo.com'],
  cosov: ['upos-sz-mirrorcosov.bilivideo.com', 'upos-sz-mirrorcos.bilivideo.com'],
};

export interface CdnProbeRecord {
  bestHost: string;
  rankedHosts: string[];
  latencies: Record<string, number>;
  ts: number;
  cooldownUntil?: number;
}

export interface CdnCacheLookup {
  hit: boolean;
  inCooldown: boolean;
  record: CdnProbeRecord | null;
}

export interface ProbeCdnOptions {
  /** Optional real swappable UPOS `/upgcxcode/` URL to verify HTTP 206 playability + RTT */
  sampleUposUrl?: string | null;
  /** Override candidate host list (useful for tests) */
  candidates?: readonly string[];
  /** Override per-probe timeout ms */
  timeoutMs?: number;
  /** Current timestamp in ms */
  now?: number;
}

export function readCdnCache(ttlMs: number, now = Date.now()): CdnCacheLookup {
  const raw = storeRead(CDN_CACHE_STORE_KEY);
  if (!raw) {
    return { hit: false, inCooldown: false, record: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      storeDelete(CDN_CACHE_STORE_KEY);
      return { hit: false, inCooldown: false, record: null };
    }
    const rec = parsed as Record<string, unknown>;

    // Failure cooldown entry (bestHost empty, cooldownUntil active)
    if (
      typeof rec.cooldownUntil === 'number' &&
      Number.isFinite(rec.cooldownUntil) &&
      rec.cooldownUntil > now &&
      rec.cooldownUntil - now <= CDN_FAIL_COOLDOWN_MS + 5000
    ) {
      return {
        hit: false,
        inCooldown: true,
        record: {
          bestHost: '',
          rankedHosts: [],
          latencies: {},
          ts: typeof rec.ts === 'number' ? rec.ts : now,
          cooldownUntil: rec.cooldownUntil,
        },
      };
    }

    if (
      typeof rec.bestHost === 'string' &&
      isValidTargetUposHost(rec.bestHost) &&
      Array.isArray(rec.rankedHosts) &&
      typeof rec.ts === 'number' &&
      Number.isFinite(rec.ts) &&
      rec.ts <= now + 5000 &&
      now - rec.ts < ttlMs
    ) {
      const rankedHosts = rec.rankedHosts.filter(
        (h): h is string => typeof h === 'string' && isValidTargetUposHost(h)
      );
      if (rankedHosts.length > 0) {
        const latencies: Record<string, number> = {};
        if (rec.latencies && typeof rec.latencies === 'object' && !Array.isArray(rec.latencies)) {
          for (const [k, v] of Object.entries(rec.latencies as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
              latencies[k] = v;
            }
          }
        }
        return {
          hit: true,
          inCooldown: false,
          record: {
            bestHost: rankedHosts[0]!,
            rankedHosts,
            latencies,
            ts: rec.ts,
          },
        };
      }
    }
  } catch {
    storeDelete(CDN_CACHE_STORE_KEY);
  }
  return { hit: false, inCooldown: false, record: null };
}

export function writeCdnCache(record: CdnProbeRecord): boolean {
  return storeWrite(CDN_CACHE_STORE_KEY, JSON.stringify(record));
}

function writeCdnFailureCooldown(now: number): void {
  writeCdnCache({
    bestHost: '',
    rankedHosts: [],
    latencies: {},
    ts: now,
    cooldownUntil: now + CDN_FAIL_COOLDOWN_MS,
  });
}

function hasRedirectLocationHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'location' && typeof v === 'string' && v.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function isReachableRootProbeStatus(status: number): boolean {
  // Official Bilibili UPOS edges return 959 (Ali/HW/BOS) or 403 (Tencent COS) on `/`.
  // Strictly reject 3xx redirects (e.g. mirror hosts redirecting to P2P/PCDN) and 5xx errors.
  return (status >= 200 && status < 300) || (status >= 400 && status < 500) || status === 959;
}

function isPlayableRangeProbeStatus(status: number): boolean {
  return status === 200 || status === 206;
}

async function probeSingleHost(
  host: string,
  sampleUposUrl: string | null,
  timeoutMs: number
): Promise<{ host: string; latencyMs: number } | null> {
  const swappedUrl = sampleUposUrl ? swapUposHost(sampleUposUrl, host) : null;
  const probeUrl = swappedUrl ?? `https://${host}/`;
  const headers: Record<string, string> = swappedUrl
    ? {
        Referer: 'https://www.bilibili.com',
        Range: 'bytes=0-0',
      }
    : {
        Referer: 'https://www.bilibili.com',
      };

  const startedAt = Date.now();
  // Explicitly disable Loon Build 660+ default auto-redirect so 302-to-P2P redirects are observed and rejected.
  const res = await httpGet(probeUrl, headers, timeoutMs, { autoRedirect: false });
  if (res.error) {
    return null;
  }

  const status = Number.isInteger(res.status) ? res.status : 0;
  // Reject any HTTP 3xx or explicit Location redirect to avoid selecting P2P-redirecting edges
  if ((status >= 300 && status < 400) || hasRedirectLocationHeader(res.headers)) {
    return null;
  }

  const ok = swappedUrl
    ? isPlayableRangeProbeStatus(status)
    : isReachableRootProbeStatus(status);
  if (!ok) {
    return null;
  }

  const latencyMs = Math.max(1, Date.now() - startedAt);
  return { host, latencyMs };
}

/**
 * Resolves the optimal ordered list of official Bilibili UPOS mirror hostnames:
 * - Manual preference (`ali`/`cos`/`hw`/`bos`/`aliov`/`cosov`): returns configured hosts immediately (0 network calls).
 * - Auto mode (`auto`):
 *   1. Returns cached ranked hosts immediately on TTL cache hit (0 ms playback impact).
 *   2. Skips probing during 2-minute failure cooldown (falls back cleanly to static tier ordering).
 *   3. Otherwise runs bounded concurrent probes (`timeoutMs = 1200ms`) across candidate UPOS mirrors,
 *      ranks reachable nodes by latency, and persists the winner to `$persistentStore`.
 */
export async function resolvePreferredCdnHosts(
  config: PluginConfig,
  logger: Logger,
  options: ProbeCdnOptions = {}
): Promise<string[]> {
  if (!config.enableCdnOptimize) {
    return [];
  }

  if (config.cdnPreference !== 'auto') {
    const manual = CDN_PREFERENCE_HOSTS[config.cdnPreference];
    return manual ? [...manual] : [];
  }

  const now = options.now ?? Date.now();
  const ttlMs = Math.max(60_000, config.cdnCacheTtlMinutes * 60 * 1000);
  const cached = readCdnCache(ttlMs, now);

  if (cached.hit && cached.record) {
    logger.debug(
      `CDN cache hit: best=${cached.record.bestHost} (${cached.record.latencies[cached.record.bestHost] ?? '?'}ms)`
    );
    return [...cached.record.rankedHosts];
  }

  if (cached.inCooldown) {
    logger.debug('CDN auto-probe in failure cooldown; using static tier ordering');
    return [];
  }

  const sampleUrl =
    options.sampleUposUrl && isHostSwappableUposUrl(options.sampleUposUrl)
      ? options.sampleUposUrl
      : null;
  const rawCandidates = options.candidates ?? DEFAULT_AUTO_CDN_CANDIDATES;
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const h of rawCandidates) {
    const cleaned = h.trim().toLowerCase().replace(/\.+$/, '');
    if (isValidTargetUposHost(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      candidates.push(cleaned);
    }
  }

  if (candidates.length === 0) {
    return [];
  }

  const timeoutMs = options.timeoutMs ?? CDN_PROBE_TIMEOUT_MS;
  const probeResults = await Promise.all(
    candidates.map((host) => probeSingleHost(host, sampleUrl, timeoutMs))
  );

  const reachable = probeResults.filter(
    (item): item is { host: string; latencyMs: number } => item !== null
  );

  if (reachable.length === 0) {
    logger.warn('CDN auto-probe found no reachable mirror nodes; entering 2m cooldown');
    writeCdnFailureCooldown(now);
    return [];
  }

  reachable.sort((a, b) => a.latencyMs - b.latencyMs);
  const top = reachable.slice(0, MAX_RANKED_HOSTS);
  const rankedHosts = top.map((r) => r.host);
  const latencies: Record<string, number> = {};
  for (const r of top) {
    latencies[r.host] = r.latencyMs;
  }

  const record: CdnProbeRecord = {
    bestHost: rankedHosts[0]!,
    rankedHosts,
    latencies,
    ts: now,
  };
  writeCdnCache(record);
  logger.info(
    `CDN auto-selected ${record.bestHost} (${latencies[record.bestHost]}ms; ${reachable.length}/${candidates.length} reachable)`
  );
  return rankedHosts;
}
