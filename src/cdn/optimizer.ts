import {
  decodeFields,
  encodeFields,
  getLastString,
  makeMessageField,
  makeStringField,
  mapNestedMessageFields,
  WIRE_TYPE_BYTES,
  type ProtoField,
} from '../proto/wire.js';

export type CdnTier =
  | 'mirror_domestic'
  | 'mirror_overseas'
  | 'upos_other'
  | 'bcache'
  | 'other'
  | 'pcdn';

export interface ParsedStreamUrl {
  scheme: 'http' | 'https';
  host: string;
  port: string;
  pathname: string;
  search: string;
}

export interface OptimizeUrlListOptions {
  /** Preferred official UPOS mirror hostnames ordered fastest-first */
  preferredHosts?: readonly string[];
  /** Allow host substitution onto official UPOS mirrors (default true) */
  allowHostSwap?: boolean;
}

export interface OptimizedUrlListResult {
  baseUrl: string;
  backupUrls: string[];
  changed: boolean;
}

const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const UPOS_DOMESTIC_MIRROR_REGEX = /^upos-[a-z0-9-]+-mirror[a-z0-9-]*\.bilivideo\.com$/i;
const UPOS_OVERSEAS_MIRROR_REGEX =
  /^(?:upos-[a-z0-9-]+-mirror[a-z0-9-]*ov\.bilivideo\.com|upos-[a-z0-9-]+-mirror[a-z0-9-]*\.akamaized\.net)$/i;
const UPOS_BILIVIDEO_HOST_REGEX = /^upos-[a-z0-9-]+\.bilivideo\.com$/i;
const UPOS_AKAMAI_HOST_REGEX = /^upos-[a-z0-9-]+\.akamaized\.net$/i;
const BCACHE_HOST_REGEX = /^cn-[a-z0-9-]+\.bilivideo\.(?:com|cn)$/i;
const PCDN_HOST_REGEX =
  /(?:\.szbdyd\.com$|\.mcdn\.bilivideo\.(?:cn|com)$|\.xycdn\.com$|pcdn|mcdn)/i;
const INCOMPATIBLE_OS_PARAM_REGEX = /(?:^|[?&])os=(?:mcdn|pcdn|bcache)(?:&|$)/i;
const BCACHE_OS_PARAM_REGEX = /(?:^|[?&])os=bcache(?:&|$)/i;
const PCDN_OS_PARAM_REGEX = /(?:^|[?&])os=(?:mcdn|pcdn)(?:&|$)/i;

const TIER_WEIGHT: Record<CdnTier, number> = {
  mirror_domestic: 0,
  mirror_overseas: 1,
  upos_other: 2,
  bcache: 3,
  other: 4,
  pcdn: 5,
};

/**
 * Pure-JS HTTP(S) stream URL parser (no dependency on `globalThis.URL`, safe in Loon JSC).
 */
export function parseStreamUrl(rawUrl: string): ParsedStreamUrl | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  const match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?/i.exec(trimmed);
  if (!match) return null;

  const scheme = match[1]!.toLowerCase() as 'http' | 'https';
  let authority = match[2]!;
  // Reject userinfo@ tricks
  if (authority.includes('@')) return null;

  let host = authority;
  let port = '';
  if (authority.startsWith('[')) {
    // IPv6 literal
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return null;
    host = authority.slice(0, closeIdx + 1).toLowerCase();
    port = authority.slice(closeIdx + 1);
  } else {
    const colonIdx = authority.indexOf(':');
    if (colonIdx !== -1) {
      host = authority.slice(0, colonIdx).toLowerCase();
      port = authority.slice(colonIdx);
    } else {
      host = authority.toLowerCase();
    }
  }

  host = host.replace(/\.+$/, '');
  if (!host) return null;

  return {
    scheme,
    host,
    port,
    pathname: match[3] ?? '/',
    search: match[4] ?? '',
  };
}

export function classifyCdnHost(host: string, search = ''): CdnTier {
  const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized) return 'other';

  if (IPV4_REGEX.test(normalized) || normalized.startsWith('[')) {
    return 'pcdn';
  }
  if (PCDN_HOST_REGEX.test(normalized) || PCDN_OS_PARAM_REGEX.test(search)) {
    return 'pcdn';
  }
  if (UPOS_OVERSEAS_MIRROR_REGEX.test(normalized)) {
    return 'mirror_overseas';
  }
  if (UPOS_DOMESTIC_MIRROR_REGEX.test(normalized)) {
    return 'mirror_domestic';
  }
  if (UPOS_BILIVIDEO_HOST_REGEX.test(normalized) || UPOS_AKAMAI_HOST_REGEX.test(normalized)) {
    return 'upos_other';
  }
  if (BCACHE_HOST_REGEX.test(normalized) || BCACHE_OS_PARAM_REGEX.test(search)) {
    return 'bcache';
  }
  return 'other';
}

export function classifyStreamUrl(rawUrl: string): CdnTier {
  const parsed = parseStreamUrl(rawUrl);
  if (!parsed) return 'other';
  return classifyCdnHost(parsed.host, parsed.search);
}

/**
 * Returns true ONLY when `rawUrl` is a verified official UPOS `/upgcxcode/` VOD URL
 * whose signature (`upsig`/`uparams`) is host-independent across official `upos` mirrors.
 * Strictly rejects `mcdn`, `pcdn`, `szbdyd`, `bcache`, raw IP, and non-`/upgcxcode/` paths.
 */
export function isHostSwappableUposUrl(rawUrl: string): boolean {
  const parsed = parseStreamUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.port !== '') return false;
  if (!UPOS_BILIVIDEO_HOST_REGEX.test(parsed.host)) return false;
  if (PCDN_HOST_REGEX.test(parsed.host)) return false;
  if (!parsed.pathname.startsWith('/upgcxcode/')) return false;
  if (INCOMPATIBLE_OS_PARAM_REGEX.test(parsed.search)) return false;
  return true;
}

export function isValidTargetUposHost(host: string): boolean {
  const cleaned = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!cleaned || PCDN_HOST_REGEX.test(cleaned)) return false;
  return UPOS_BILIVIDEO_HOST_REGEX.test(cleaned) || UPOS_OVERSEAS_MIRROR_REGEX.test(cleaned);
}

/**
 * Safely swaps ONLY the host of a verified UPOS `/upgcxcode/` URL, preserving exact pathname
 * and signed query parameters untouched. Returns `null` if the source URL or target host is unsafe.
 */
export function swapUposHost(rawUrl: string, targetHost: string): string | null {
  if (!isHostSwappableUposUrl(rawUrl)) return null;
  const cleanedHost = targetHost.trim().toLowerCase().replace(/\.+$/, '');
  if (!isValidTargetUposHost(cleanedHost)) return null;
  const parsed = parseStreamUrl(rawUrl);
  if (!parsed) return null;
  return `https://${cleanedHost}${parsed.pathname}${parsed.search}`;
}

/**
 * Reorders and safely optimizes a Bilibili stream `[baseUrl, ...backupUrls]` list:
 * 1. When preferred official UPOS host(s) are available AND the stream has a compatible UPOS `/upgcxcode/` URL,
 *    promotes an existing matching UPOS URL or synthesizes a host-swapped UPOS primary while preserving ALL
 *    original URLs as ordered fallbacks (official UPOS backups first, bcache next, PCDN/MCDN last).
 * 2. When no compatible UPOS URL exists (e.g. pure MCDN/PCDN/BCache), NEVER fabricates an incompatible UPOS
 *    URL; only safely reorders existing URLs by tier and keeps every original URL intact.
 */
export function optimizeUrlList(
  baseUrl: string,
  backupUrls: readonly string[],
  options: OptimizeUrlListOptions = {}
): OptimizedUrlListResult {
  const allowHostSwap = options.allowHostSwap !== false;
  const rawInputs: string[] = [];
  if (typeof baseUrl === 'string' && baseUrl.trim().length > 0) {
    rawInputs.push(baseUrl.trim());
  }
  for (const u of backupUrls) {
    if (typeof u === 'string' && u.trim().length > 0) {
      rawInputs.push(u.trim());
    }
  }

  if (rawInputs.length === 0) {
    return { baseUrl, backupUrls: [...backupUrls], changed: false };
  }

  // Deduplicate original URLs preserving first-seen order
  const dedupedOriginals: string[] = [];
  const seenOrig = new Set<string>();
  for (const u of rawInputs) {
    if (!seenOrig.has(u)) {
      seenOrig.add(u);
      dedupedOriginals.push(u);
    }
  }

  const preferredList: string[] = [];
  const preferredRank = new Map<string, number>();
  for (const rawHost of options.preferredHosts ?? []) {
    const cleaned = rawHost.trim().toLowerCase().replace(/\.+$/, '');
    if (isValidTargetUposHost(cleaned) && !preferredRank.has(cleaned)) {
      preferredRank.set(cleaned, preferredList.length);
      preferredList.push(cleaned);
    }
  }

  // Find best swappable UPOS template URL from original list (prefer domestic mirror, then any swappable UPOS)
  let swappableTemplate: string | null = null;
  for (const u of dedupedOriginals) {
    if (isHostSwappableUposUrl(u)) {
      if (!swappableTemplate || classifyStreamUrl(u) === 'mirror_domestic') {
        swappableTemplate = u;
        if (classifyStreamUrl(u) === 'mirror_domestic') break;
      }
    }
  }

  // Sort original URLs: preferred ranked UPOS hosts first, then tier priority, then original order
  const indexedOriginals = dedupedOriginals.map((url, idx) => {
    const parsed = parseStreamUrl(url);
    const host = parsed?.host ?? '';
    const tier = parsed ? classifyCdnHost(parsed.host, parsed.search) : 'other';
    const prefIdx = preferredRank.has(host) ? preferredRank.get(host)! : Number.MAX_SAFE_INTEGER;
    return { url, idx, host, tier, prefIdx };
  });

  indexedOriginals.sort((a, b) => {
    if (a.prefIdx !== b.prefIdx) return a.prefIdx - b.prefIdx;
    const tw = TIER_WEIGHT[a.tier] - TIER_WEIGHT[b.tier];
    if (tw !== 0) return tw;
    return a.idx - b.idx;
  });

  const finalUrls: string[] = [];
  const finalSeen = new Set<string>();
  const addUrl = (u: string): void => {
    if (!finalSeen.has(u)) {
      finalSeen.add(u);
      finalUrls.push(u);
    }
  };

  // If we have a preferred UPOS host AND a verified swappable UPOS template, ensure the top preferred
  // UPOS host is placed first (reusing an existing matching URL if present, otherwise host-swapping).
  if (allowHostSwap && swappableTemplate && preferredList.length > 0) {
    const bestHost = preferredList[0]!;
    const existingBest = indexedOriginals.find(
      (item) => item.host === bestHost && isHostSwappableUposUrl(item.url)
    );
    if (existingBest) {
      addUrl(existingBest.url);
    } else {
      const swapped = swapUposHost(swappableTemplate, bestHost);
      if (swapped) {
        addUrl(swapped);
      }
    }

    // Add second preferred host as high-priority backup if available and distinct
    if (preferredList.length > 1) {
      const secondHost = preferredList[1]!;
      const existingSecond = indexedOriginals.find(
        (item) => item.host === secondHost && isHostSwappableUposUrl(item.url)
      );
      if (existingSecond) {
        addUrl(existingSecond.url);
      } else {
        const swappedSecond = swapUposHost(swappableTemplate, secondHost);
        if (swappedSecond) {
          addUrl(swappedSecond);
        }
      }
    }
  }

  // Append ALL original URLs in optimized tier/rank order so fallback is 100% guaranteed
  for (const item of indexedOriginals) {
    addUrl(item.url);
  }

  const nextBaseUrl = finalUrls[0]!;
  const nextBackupUrls = finalUrls.slice(1);

  const origChanged =
    nextBaseUrl !== baseUrl ||
    nextBackupUrls.length !== backupUrls.length ||
    nextBackupUrls.some((u, i) => u !== backupUrls[i]);

  return {
    baseUrl: nextBaseUrl,
    backupUrls: nextBackupUrls,
    changed: origChanged,
  };
}

/**
 * Merges all `wireType === WIRE_TYPE_BYTES` occurrences of a singular embedded message field
 * in wire order (Protobuf `Message::MergeFrom` semantics), preserving any same-field-number
 * fields with non-bytes wire types untouched.
 * Returns `null` if no bytes occurrences exist or if any occurrence fails protobuf decoding.
 */
function getMergedSingularMessageFields(
  fields: readonly ProtoField[],
  fieldNumber: number
): ProtoField[] | null {
  const merged: ProtoField[] = [];
  let count = 0;
  for (const f of fields) {
    if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
      count += 1;
      if (f.bytes.length > 0) {
        try {
          merged.push(...decodeFields(f.bytes));
        } catch {
          return null;
        }
      }
    }
  }
  return count > 0 ? merged : null;
}

/**
 * Transforms a singular embedded message field by first merging all `wireType === WIRE_TYPE_BYTES`
 * wire occurrences in wire order, running `transformer` once on the merged field list, and
 * replacing only the `wireType === WIRE_TYPE_BYTES` occurrences with the single transformed message
 * (leaving all non-bytes fields with the same fieldNumber untouched byte-for-byte).
 */
function mapSingularMessageField(
  fields: readonly ProtoField[],
  fieldNumber: number,
  transformer: (merged: ProtoField[]) => { fields: ProtoField[]; changed: boolean }
): { fields: ProtoField[]; changed: boolean } {
  const merged = getMergedSingularMessageFields(fields, fieldNumber);
  if (merged === null) {
    return { fields: fields as ProtoField[], changed: false };
  }

  const res = transformer(merged);
  if (!res.changed) {
    return { fields: fields as ProtoField[], changed: false };
  }

  const next: ProtoField[] = [];
  let replaced = false;
  for (const f of fields) {
    if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
      if (!replaced) {
        next.push(makeMessageField(fieldNumber, res.fields));
        replaced = true;
      }
    } else {
      next.push(f);
    }
  }
  return { fields: next, changed: true };
}

function optimizeProtoUrlPair(
  fields: ProtoField[],
  baseFieldNum: number,
  backupFieldNum: number,
  options: OptimizeUrlListOptions
): { fields: ProtoField[]; changed: boolean } {
  const baseUrl = getLastString(fields, baseFieldNum) ?? '';
  const backupUrls: string[] = [];
  for (const f of fields) {
    if (f.fieldNumber === backupFieldNum && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
      const s = getLastString([f], backupFieldNum);
      if (s) backupUrls.push(s);
    }
  }

  if (!baseUrl && backupUrls.length === 0) {
    return { fields, changed: false };
  }

  const res = optimizeUrlList(baseUrl, backupUrls, options);
  if (!res.changed) {
    return { fields, changed: false };
  }

  // Rebuild field list preserving all unrelated, unknown, and non-bytes (wireType !== 2) fields in order
  const next: ProtoField[] = [];
  let insertedBase = false;
  let insertedBackups = false;

  for (const f of fields) {
    if (f.fieldNumber === baseFieldNum && f.wireType === WIRE_TYPE_BYTES) {
      if (!insertedBase) {
        next.push(makeStringField(baseFieldNum, res.baseUrl));
        insertedBase = true;
      }
    } else if (f.fieldNumber === backupFieldNum && f.wireType === WIRE_TYPE_BYTES) {
      if (!insertedBackups) {
        for (const bu of res.backupUrls) {
          next.push(makeStringField(backupFieldNum, bu));
        }
        insertedBackups = true;
      }
    } else {
      next.push(f);
    }
  }

  if (!insertedBase && res.baseUrl) {
    next.push(makeStringField(baseFieldNum, res.baseUrl));
  }
  if (!insertedBackups && res.backupUrls.length > 0) {
    for (const bu of res.backupUrls) {
      next.push(makeStringField(backupFieldNum, bu));
    }
  }

  return { fields: next, changed: true };
}

function optimizeDashVideoFields(
  fields: ProtoField[],
  options: OptimizeUrlListOptions
): { fields: ProtoField[]; changed: boolean } {
  // DashVideo: field 1 = base_url, field 2 = repeated backup_url
  return optimizeProtoUrlPair(fields, 1, 2, options);
}

function optimizeDashItemFields(
  fields: ProtoField[],
  options: OptimizeUrlListOptions
): { fields: ProtoField[]; changed: boolean } {
  // DashItem: field 2 = base_url, field 3 = repeated backup_url
  return optimizeProtoUrlPair(fields, 2, 3, options);
}

function optimizeResponseUrlFields(
  fields: ProtoField[],
  options: OptimizeUrlListOptions
): { fields: ProtoField[]; changed: boolean } {
  // ResponseUrl: field 4 = url, field 5 = repeated backup_url
  return optimizeProtoUrlPair(fields, 4, 5, options);
}

function optimizeVodOrVideoInfoFields(
  vodFields: ProtoField[],
  options: OptimizeUrlListOptions
): { fields: ProtoField[]; changed: boolean } {
  let fields = vodFields;
  let changed = false;

  // Field 5: repeated Stream stream_list (each Stream entry processed independently;
  // singular oneof branches inside a Stream are merged before optimizing)
  const streamRes = mapNestedMessageFields(fields, 5, (streamFields) => {
    let cur = streamFields;
    let sc = false;
    // Field 2: singular DashVideo dash_video
    const dv = mapSingularMessageField(cur, 2, (f) => optimizeDashVideoFields(f, options));
    if (dv.changed) {
      cur = dv.fields;
      sc = true;
    }
    // Field 3: singular SegmentVideo segment_video -> Field 1: repeated ResponseUrl segment
    const sv = mapSingularMessageField(cur, 3, (segVidFields) =>
      mapNestedMessageFields(segVidFields, 1, (f) => optimizeResponseUrlFields(f, options))
    );
    if (sv.changed) {
      cur = sv.fields;
      sc = true;
    }
    // Field 4: singular MultiDashVideo multi_dash_video -> Field 1: repeated DashVideo dash_videos
    const mdv = mapSingularMessageField(cur, 4, (multiFields) =>
      mapNestedMessageFields(multiFields, 1, (f) => optimizeDashVideoFields(f, options))
    );
    if (mdv.changed) {
      cur = mdv.fields;
      sc = true;
    }
    return { fields: cur, changed: sc };
  });
  if (streamRes.changed) {
    fields = streamRes.fields;
    changed = true;
  }

  // Field 6: repeated DashItem dash_audio
  const audioRes = mapNestedMessageFields(fields, 6, (f) => optimizeDashItemFields(f, options));
  if (audioRes.changed) {
    fields = audioRes.fields;
    changed = true;
  }

  // Field 7: singular DolbyItem dolby -> Field 2: repeated DashItem audio
  const dolbyRes = mapSingularMessageField(fields, 7, (dolbyFields) =>
    mapNestedMessageFields(dolbyFields, 2, (f) => optimizeDashItemFields(f, options))
  );
  if (dolbyRes.changed) {
    fields = dolbyRes.fields;
    changed = true;
  }

  // Field 9: singular LossLessItem loss_less_item -> Field 2: singular DashItem audio
  const flacRes = mapSingularMessageField(fields, 9, (flacFields) =>
    mapSingularMessageField(flacFields, 2, (f) => optimizeDashItemFields(f, options))
  );
  if (flacRes.changed) {
    fields = flacRes.fields;
    changed = true;
  }

  return { fields, changed };
}

/**
 * Optimizes stream CDN URLs inside gRPC `PlayViewUniteReply`, `app.playurl.v1.PlayViewReply`,
 * and `pgc.gateway.player.v2.PlayViewReply` (all share singular Root Field 1 = VodInfo / VideoInfo).
 */
export function optimizePlayViewGrpcPayload(
  payload: Uint8Array,
  options: OptimizeUrlListOptions = {}
): { payload: Uint8Array; changed: boolean } {
  if (payload.length === 0) return { payload, changed: false };
  try {
    const rootFields = decodeFields(payload);
    // Singular Root field 1: vod_info (PlayViewUniteReply) / video_info (PlayViewReply)
    const res = mapSingularMessageField(rootFields, 1, (vodFields) =>
      optimizeVodOrVideoInfoFields(vodFields, options)
    );
    if (!res.changed) {
      return { payload, changed: false };
    }
    return { payload: encodeFields(res.fields), changed: true };
  } catch {
    return { payload, changed: false };
  }
}

function findSwappableUrlInProtoFields(
  fields: readonly ProtoField[],
  baseFieldNum: number,
  backupFieldNum: number
): string | null {
  const base = getLastString(fields, baseFieldNum);
  if (base && isHostSwappableUposUrl(base)) return base;
  for (const f of fields) {
    if (f.fieldNumber === backupFieldNum && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
      const s = getLastString([f], backupFieldNum);
      if (s && isHostSwappableUposUrl(s)) return s;
    }
  }
  return null;
}

function collectRepeatedMessageFields(
  fields: readonly ProtoField[],
  fieldNumber: number
): ProtoField[][] {
  const list: ProtoField[][] = [];
  for (const f of fields) {
    if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes && f.bytes.length > 0) {
      try {
        list.push(decodeFields(f.bytes));
      } catch {
        // Ignore malformed individual entry
      }
    }
  }
  return list;
}

/**
 * Extracts a single real swappable UPOS `/upgcxcode/` URL from a PlayView/PlayViewUnite gRPC reply
 * so the auto-probe can verify real HTTP 206 playability + RTT across candidate mirrors.
 * Traverses the full media hierarchy (DashAudio, Dolby, LossLess, DashVideo, SegmentVideo.ResponseUrl,
 * MultiDashVideo) with singular message merging aligned with `optimizePlayViewGrpcPayload`.
 */
export function findSampleUposUrlFromGrpc(payload: Uint8Array): string | null {
  if (payload.length === 0) return null;
  try {
    const root = decodeFields(payload);
    const vod = getMergedSingularMessageFields(root, 1);
    if (!vod) return null;

    // 1. Prefer dash_audio (field 6, repeated DashItem)
    for (const audioFields of collectRepeatedMessageFields(vod, 6)) {
      const found = findSwappableUrlInProtoFields(audioFields, 2, 3);
      if (found) return found;
    }

    // 2. Dolby audio (field 7 singular DolbyItem -> field 2 repeated DashItem)
    const dolbyFields = getMergedSingularMessageFields(vod, 7);
    if (dolbyFields) {
      for (const dolbyAudio of collectRepeatedMessageFields(dolbyFields, 2)) {
        const found = findSwappableUrlInProtoFields(dolbyAudio, 2, 3);
        if (found) return found;
      }
    }

    // 3. LossLess / Hi-Res audio (field 9 singular LossLessItem -> field 2 singular DashItem)
    const flacFields = getMergedSingularMessageFields(vod, 9);
    if (flacFields) {
      const flacAudio = getMergedSingularMessageFields(flacFields, 2);
      if (flacAudio) {
        const found = findSwappableUrlInProtoFields(flacAudio, 2, 3);
        if (found) return found;
      }
    }

    // 4. stream_list (field 5 repeated Stream -> singular DashVideo / SegmentVideo / MultiDashVideo)
    for (const streamFields of collectRepeatedMessageFields(vod, 5)) {
      const dashVideo = getMergedSingularMessageFields(streamFields, 2);
      if (dashVideo) {
        const found = findSwappableUrlInProtoFields(dashVideo, 1, 2);
        if (found) return found;
      }

      const segmentVideo = getMergedSingularMessageFields(streamFields, 3);
      if (segmentVideo) {
        for (const respUrlFields of collectRepeatedMessageFields(segmentVideo, 1)) {
          const found = findSwappableUrlInProtoFields(respUrlFields, 4, 5);
          if (found) return found;
        }
      }

      const multiDashVideo = getMergedSingularMessageFields(streamFields, 4);
      if (multiDashVideo) {
        for (const subDashVideo of collectRepeatedMessageFields(multiDashVideo, 1)) {
          const found = findSwappableUrlInProtoFields(subDashVideo, 1, 2);
          if (found) return found;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function optimizeJsonMediaItem(
  item: Record<string, unknown>,
  options: OptimizeUrlListOptions
): boolean {
  const hasCamelBase = typeof item.baseUrl === 'string';
  const hasSnakeBase = typeof item.base_url === 'string';
  const hasUrl = typeof item.url === 'string';

  // Collect ALL non-empty primary URL aliases in stable order so distinct alias values are never dropped
  const rawPrimaryUrls: string[] = [];
  if (hasCamelBase && (item.baseUrl as string).trim().length > 0) {
    rawPrimaryUrls.push((item.baseUrl as string).trim());
  }
  if (hasSnakeBase && (item.base_url as string).trim().length > 0) {
    rawPrimaryUrls.push((item.base_url as string).trim());
  }
  if (hasUrl && (item.url as string).trim().length > 0) {
    rawPrimaryUrls.push((item.url as string).trim());
  }

  const camelBackups = Array.isArray(item.backupUrl)
    ? item.backupUrl.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    : null;
  const snakeBackups = Array.isArray(item.backup_url)
    ? item.backup_url.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    : null;

  const primaryBaseUrl = rawPrimaryUrls[0] ?? '';

  // Merge extra distinct primary URLs + BOTH backupUrl and backup_url in stable order without losing any URL
  const mergedBackups: string[] = [];
  const seenBackups = new Set<string>();
  const pushBackup = (u: string): void => {
    const trimmed = u.trim();
    if (trimmed && !seenBackups.has(trimmed)) {
      seenBackups.add(trimmed);
      mergedBackups.push(trimmed);
    }
  };
  for (let i = 1; i < rawPrimaryUrls.length; i += 1) {
    pushBackup(rawPrimaryUrls[i]!);
  }
  if (camelBackups !== null) {
    for (const u of camelBackups) pushBackup(u);
  }
  if (snakeBackups !== null) {
    for (const u of snakeBackups) pushBackup(u);
  }

  if (!primaryBaseUrl && mergedBackups.length === 0) {
    return false;
  }

  const res = optimizeUrlList(primaryBaseUrl, mergedBackups, options);

  const needsBaseWrite =
    (hasCamelBase && item.baseUrl !== res.baseUrl) ||
    (hasSnakeBase && item.base_url !== res.baseUrl) ||
    (hasUrl && item.url !== res.baseUrl);

  const needsBackupWrite =
    (camelBackups !== null && !stringArraysEqual(camelBackups, res.backupUrls)) ||
    (snakeBackups !== null && !stringArraysEqual(snakeBackups, res.backupUrls)) ||
    (camelBackups === null && snakeBackups === null && res.backupUrls.length > 0);

  if (!res.changed && !needsBaseWrite && !needsBackupWrite) {
    return false;
  }

  if (hasCamelBase) item.baseUrl = res.baseUrl;
  if (hasSnakeBase) item.base_url = res.baseUrl;
  if (hasUrl) item.url = res.baseUrl;

  if (camelBackups !== null) item.backupUrl = [...res.backupUrls];
  if (snakeBackups !== null) item.backup_url = [...res.backupUrls];
  if (camelBackups === null && snakeBackups === null && res.backupUrls.length > 0) {
    if (hasCamelBase) item.backupUrl = [...res.backupUrls];
    else item.backup_url = [...res.backupUrls];
  }

  return true;
}

function collectJsonMediaContainers(json: Record<string, unknown>): Array<Record<string, unknown>> {
  const containers: Array<Record<string, unknown>> = [];
  const data = json.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    containers.push(data as Record<string, unknown>);
  }
  const result = json.result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const resObj = result as Record<string, unknown>;
    containers.push(resObj);
    const vi = resObj.video_info;
    if (vi && typeof vi === 'object' && !Array.isArray(vi)) {
      containers.push(vi as Record<string, unknown>);
    }
  }
  return containers;
}

function collectJsonStreamItems(json: Record<string, unknown>): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const container of collectJsonMediaContainers(json)) {
    const dash = container.dash;
    if (dash && typeof dash === 'object' && !Array.isArray(dash)) {
      const dashObj = dash as Record<string, unknown>;
      for (const key of ['video', 'audio']) {
        const arr = dashObj[key];
        if (Array.isArray(arr)) {
          for (const el of arr) {
            if (el && typeof el === 'object' && !Array.isArray(el)) {
              items.push(el as Record<string, unknown>);
            }
          }
        }
      }
      const dolby = dashObj.dolby;
      if (dolby && typeof dolby === 'object' && !Array.isArray(dolby)) {
        const dolbyAudio = (dolby as Record<string, unknown>).audio;
        if (Array.isArray(dolbyAudio)) {
          for (const el of dolbyAudio) {
            if (el && typeof el === 'object' && !Array.isArray(el)) {
              items.push(el as Record<string, unknown>);
            }
          }
        }
      }
      const flac = dashObj.flac;
      if (flac && typeof flac === 'object' && !Array.isArray(flac)) {
        const flacAudio = (flac as Record<string, unknown>).audio;
        if (flacAudio && typeof flacAudio === 'object' && !Array.isArray(flacAudio)) {
          items.push(flacAudio as Record<string, unknown>);
        }
      }
    }

    const durl = container.durl;
    if (Array.isArray(durl)) {
      for (const el of durl) {
        if (el && typeof el === 'object' && !Array.isArray(el)) {
          items.push(el as Record<string, unknown>);
        }
      }
    }
  }
  return items;
}

export function findSampleUposUrlFromJson(json: Record<string, unknown>): string | null {
  for (const item of collectJsonStreamItems(json)) {
    for (const key of ['baseUrl', 'base_url', 'url']) {
      const v = item[key];
      if (typeof v === 'string' && isHostSwappableUposUrl(v)) {
        return v;
      }
    }
    for (const key of ['backupUrl', 'backup_url']) {
      const arr = item[key];
      if (Array.isArray(arr)) {
        for (const u of arr) {
          if (typeof u === 'string' && isHostSwappableUposUrl(u)) {
            return u;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Optimizes stream CDN URLs inside JSON `/x/player/(wbi/)?playurl` and `/pgc/player/(web|api)/playurl` responses.
 */
export function optimizePlayUrlJson(
  json: Record<string, unknown>,
  options: OptimizeUrlListOptions = {}
): boolean {
  let changed = false;
  for (const item of collectJsonStreamItems(json)) {
    if (optimizeJsonMediaItem(item, options)) {
      changed = true;
    }
  }
  return changed;
}
