import {
  notify,
  storeRead,
  storeWrite,
  type Logger,
  type PluginConfig,
} from '../loon/runtime.js';
import { unwrapGrpcFrame } from '../proto/grpc.js';
import { decodeFields, getLastVarint, WIRE_TYPE_BYTES } from '../proto/wire.js';
import { aidToBvid, bvidToAid } from '../sponsorblock/bvid.js';
import { fetchSegmentsForVideo, type SkipSegment } from '../sponsorblock/client.js';
import {
  formatTimestamp,
  getCategoryLabel,
  injectDmSegMobile,
  injectLegacyViewProgress,
  injectViewUniteViewProgress,
} from '../sponsorblock/injector.js';

export interface DecodedViewProgressReq {
  aid: bigint;
  cid: bigint;
}

export interface DecodedDmSegMobileReq {
  aid: bigint;
  cid: bigint;
  segmentIndex: number;
}

export interface ResolvedVideoIdentity {
  aid: string;
  bvid: string;
  cid: string;
  segmentIndex: number;
}

export type SponsorBlockEndpointKind = 'view_progress' | 'dm_seg';

interface ActiveTraceRecord extends ResolvedVideoIdentity {
  ts: number;
  consumed?: false;
  conflict?: false;
}

interface TombstoneTraceRecord {
  ts: number;
  consumed?: true;
  conflict?: true;
}

type StoredTraceRecord = ActiveTraceRecord | TombstoneTraceRecord;

interface TraceIndexEntry {
  key: string;
  ts: number;
}

type NotifyDedupMap = Record<string, number>;

const BVID_REGEX = /^BV1[0-9A-Za-z]{9}$/;
const TRACE_KEY_PREFIX = 'bsb:t:v2:';
const TRACE_INDEX_KEY = 'bsb:t:idx:v2';
const MAX_TRACE_INDEX_ENTRIES = 64;
const TRACE_TTL_MS = 60 * 1000;
const TRACE_FUTURE_SKEW_MS = 5 * 1000;
const MIN_TRACE_ID_LEN = 8;
const MAX_TRACE_ID_LEN = 128;

const NOTIFY_STORE_KEY = 'bsb:notify:v1';
const MAX_NOTIFY_ENTRIES = 64;
const NOTIFY_DEDUP_TTL_MS = 120 * 1000;

const PATH_VIEWUNITE_VIEW_PROGRESS = '/bilibili.app.viewunite.v1.View/ViewProgress';
const PATH_LEGACY_VIEW_PROGRESS = '/bilibili.app.view.v1.View/ViewProgress';
const PATH_DM_SEG_MOBILE = '/bilibili.community.service.dm.v1.DM/DmSegMobile';

export function extractUrlPathname(url: string): string {
  const noHash = url.split('#', 1)[0] ?? url;
  const noQuery = noHash.split('?', 1)[0] ?? noHash;
  const schemeIdx = noQuery.indexOf('://');
  if (schemeIdx !== -1) {
    const slashIdx = noQuery.indexOf('/', schemeIdx + 3);
    return slashIdx === -1 ? '' : noQuery.slice(slashIdx);
  }
  return noQuery;
}

function parsePositiveBigInt(value: string | undefined): bigint | null {
  if (!value || !/^\d+$/.test(value.trim())) return null;
  try {
    const parsed = BigInt(value.trim());
    return parsed > 0n ? parsed : null;
  } catch {
    return null;
  }
}

function parseQueryParams(url: string): Record<string, string> {
  const out: Record<string, string> = {};
  const qIdx = url.indexOf('?');
  if (qIdx === -1) return out;
  const hashIdx = url.indexOf('#', qIdx);
  const query = hashIdx === -1 ? url.slice(qIdx + 1) : url.slice(qIdx + 1, hashIdx);
  for (const pair of query.split('&')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    let key = pair.slice(0, eqIdx);
    let val = pair.slice(eqIdx + 1);
    try {
      key = decodeURIComponent(key);
      val = decodeURIComponent(val);
    } catch {
      // keep raw
    }
    out[key.toLowerCase()] = val;
  }
  return out;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export function extractValidTraceId(headers: Record<string, string> | undefined): string | null {
  const raw = getHeaderCaseInsensitive(headers, 'x-bili-trace-id');
  if (!raw) return null;
  if (raw.length < MIN_TRACE_ID_LEN || raw.length > MAX_TRACE_ID_LEN) return null;
  if (/[\s\r\n\0]/.test(raw)) return null;
  return raw;
}

export function makeTraceStorageKey(endpointKind: SponsorBlockEndpointKind, traceId: string): string {
  return `${TRACE_KEY_PREFIX}${endpointKind}:${traceId}`;
}

function isValidTraceTimestamp(ts: unknown, now: number): ts is number {
  return (
    typeof ts === 'number' &&
    Number.isFinite(ts) &&
    ts <= now + TRACE_FUTURE_SKEW_MS &&
    now - ts < TRACE_TTL_MS
  );
}

function parseStoredTraceRecord(raw: string | null): StoredTraceRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.ts !== 'number' || !Number.isFinite(rec.ts)) return null;

    if (rec.conflict === true) {
      return { conflict: true, ts: rec.ts };
    }
    if (rec.consumed === true) {
      return { consumed: true, ts: rec.ts };
    }
    if (
      typeof rec.aid === 'string' &&
      parsePositiveBigInt(rec.aid) !== null &&
      typeof rec.bvid === 'string' &&
      BVID_REGEX.test(rec.bvid) &&
      typeof rec.cid === 'string' &&
      parsePositiveBigInt(rec.cid) !== null &&
      typeof rec.segmentIndex === 'number' &&
      Number.isInteger(rec.segmentIndex) &&
      rec.segmentIndex >= 1
    ) {
      return {
        aid: rec.aid,
        bvid: rec.bvid,
        cid: rec.cid,
        segmentIndex: rec.segmentIndex,
        ts: rec.ts,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function identitiesEqual(a: ResolvedVideoIdentity, b: ResolvedVideoIdentity): boolean {
  return (
    a.aid === b.aid &&
    a.bvid === b.bvid &&
    a.cid === b.cid &&
    a.segmentIndex === b.segmentIndex
  );
}

/**
 * Advisory-only cleanup index for expired per-request trace keys.
 * Index state never gates correctness of any individual `bsb:t:v2:*` key.
 */
function maintainTraceCleanupIndex(activeKey: string, now: number): void {
  try {
    const raw = storeRead(TRACE_INDEX_KEY);
    let list: TraceIndexEntry[] = [];
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as TraceIndexEntry).key === 'string' &&
            typeof (item as TraceIndexEntry).ts === 'number' &&
            Number.isFinite((item as TraceIndexEntry).ts)
          ) {
            list.push({
              key: (item as TraceIndexEntry).key,
              ts: (item as TraceIndexEntry).ts,
            });
          }
        }
      }
    }

    const kept: TraceIndexEntry[] = [];
    for (const item of list) {
      if (item.key === activeKey) continue;
      if (now - item.ts >= TRACE_TTL_MS) {
        // Re-check the independent key before clearing so stale index metadata can never erase a live key.
        const rec = parseStoredTraceRecord(storeRead(item.key));
        if (!rec || !isValidTraceTimestamp(rec.ts, now)) {
          storeWrite(item.key, '');
        } else {
          kept.push({ key: item.key, ts: rec.ts });
        }
      } else {
        kept.push(item);
      }
    }
    kept.push({ key: activeKey, ts: now });

    if (kept.length > MAX_TRACE_INDEX_ENTRIES) {
      kept.sort((a, b) => a.ts - b.ts);
      const overflow = kept.splice(0, kept.length - MAX_TRACE_INDEX_ENTRIES);
      for (const old of overflow) {
        if (old.key !== activeKey) {
          // Only clear overflow key if it is actually expired; never evict a live independent key
          const rec = parseStoredTraceRecord(storeRead(old.key));
          if (!rec || !isValidTraceTimestamp(rec.ts, now)) {
            storeWrite(old.key, '');
          }
        }
      }
    }

    storeWrite(TRACE_INDEX_KEY, JSON.stringify(kept));
  } catch {
    // Advisory index maintenance must never break independent key storage
  }
}

export function recordTraceIdentity(
  endpointKind: SponsorBlockEndpointKind,
  traceId: string,
  identity: ResolvedVideoIdentity,
  now = Date.now()
): void {
  const key = makeTraceStorageKey(endpointKind, traceId);
  const existing = parseStoredTraceRecord(storeRead(key));

  if (existing && isValidTraceTimestamp(existing.ts, now)) {
    if (
      existing.conflict === true ||
      existing.consumed === true ||
      !identitiesEqual(existing as ActiveTraceRecord, identity)
    ) {
      // Conflicting identity or post-consume reuse under same traceId: poison with conflict tombstone
      storeWrite(key, JSON.stringify({ conflict: true, ts: now }));
      maintainTraceCleanupIndex(key, now);
      return;
    }
  }

  storeWrite(
    key,
    JSON.stringify({
      aid: identity.aid,
      bvid: identity.bvid,
      cid: identity.cid,
      segmentIndex: identity.segmentIndex,
      ts: now,
    })
  );
  maintainTraceCleanupIndex(key, now);
}

export function consumeTraceIdentity(
  endpointKind: SponsorBlockEndpointKind,
  traceId: string,
  now = Date.now()
): ResolvedVideoIdentity | null {
  const key = makeTraceStorageKey(endpointKind, traceId);
  const existing = parseStoredTraceRecord(storeRead(key));
  if (!existing || !isValidTraceTimestamp(existing.ts, now)) {
    return null;
  }
  if (existing.conflict === true || existing.consumed === true) {
    return null;
  }

  const active = existing as ActiveTraceRecord;
  // Strictly enforce 1:1 single-use consumption: only return identity if consumed marker persists.
  const marked = storeWrite(key, JSON.stringify({ consumed: true, ts: active.ts }));
  if (!marked) {
    return null;
  }

  return {
    aid: active.aid,
    bvid: active.bvid,
    cid: active.cid,
    segmentIndex: active.segmentIndex,
  };
}

function readNotifyDedupMap(now: number): NotifyDedupMap {
  const raw = storeRead(NOTIFY_STORE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: NotifyDedupMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && now - v < NOTIFY_DEDUP_TTL_MS) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeNotifyDedupMap(map: NotifyDedupMap): void {
  const entries = Object.entries(map);
  if (entries.length > MAX_NOTIFY_ENTRIES) {
    entries.sort((a, b) => a[1] - b[1]);
    const trimmed = entries.slice(entries.length - MAX_NOTIFY_ENTRIES);
    const bounded: NotifyDedupMap = {};
    for (const [k, v] of trimmed) {
      bounded[k] = v;
    }
    storeWrite(NOTIFY_STORE_KEY, JSON.stringify(bounded));
    return;
  }
  storeWrite(NOTIFY_STORE_KEY, JSON.stringify(map));
}

function maybeNotifySponsorBlockHit(
  bvid: string,
  cid: string,
  segments: readonly SkipSegment[],
  now: number
): void {
  if (segments.length === 0) return;
  const dedupKey = `${bvid}:${cid}`;
  const map = readNotifyDedupMap(now);
  if (map[dedupKey] !== undefined) {
    return;
  }

  const first = segments[0]!;
  let content: string;
  if (segments.length === 1) {
    content = `已标记${getCategoryLabel(first.category)} ${formatTimestamp(first.start)} → ${formatTimestamp(
      first.end
    )}，开启弹幕可点击空降或拖动进度条跳过`;
  } else {
    const preview = segments
      .slice(0, 3)
      .map((s) => `${getCategoryLabel(s.category)} ${formatTimestamp(s.start)}→${formatTimestamp(s.end)}`)
      .join('、');
    const suffix = segments.length > 3 ? `等 ${segments.length} 处` : '';
    content = `已标记 ${preview}${suffix}，开启弹幕可点击空降或拖动进度条跳过`;
  }

  // Only record dedup entry after notify() actually succeeds.
  const sent = notify('B站空降助手', bvid, content);
  if (sent) {
    map[dedupKey] = now;
    writeNotifyDedupMap(map);
  }
}

export function decodeViewProgressReq(reqBody: unknown): DecodedViewProgressReq | null {
  const frame = unwrapGrpcFrame(reqBody);
  if (!frame || frame.payload.length === 0) return null;
  try {
    const fields = decodeFields(frame.payload);
    // Protobuf last-one-wins for non-repeated scalar fields
    const aid = getLastVarint(fields, 1);
    const cid = getLastVarint(fields, 2);
    if (!aid || aid <= 0n || !cid || cid <= 0n) return null;
    return { aid, cid };
  } catch {
    return null;
  }
}

export function decodeDmSegMobileReq(reqBody: unknown): DecodedDmSegMobileReq | null {
  const frame = unwrapGrpcFrame(reqBody);
  if (!frame || frame.payload.length === 0) return null;
  try {
    const fields = decodeFields(frame.payload);
    // Protobuf last-one-wins for non-repeated scalar fields
    const pid = getLastVarint(fields, 1); // aid
    const oid = getLastVarint(fields, 2); // cid
    const dmType = getLastVarint(fields, 3); // 1 = video danmaku
    const segIdx = getLastVarint(fields, 4) ?? 1n;
    if (dmType !== 1n || !pid || pid <= 0n || !oid || oid <= 0n) return null;
    const segmentIndex = segIdx >= 1n ? Number(segIdx) : 1;
    return { aid: pid, cid: oid, segmentIndex };
  } catch {
    return null;
  }
}

/**
 * Extracts verifiable identity strictly from the current request's URL query parameters or headers.
 * Never consults any cross-request global unkeyed cache.
 */
function resolveIdentityFromUrlOrHeaders(
  url: string,
  reqHeaders: Record<string, string> | undefined,
  isDmSeg: boolean
): ResolvedVideoIdentity | null {
  const query = parseQueryParams(url);

  if (isDmSeg && query.type !== undefined && query.type !== '1') {
    return null;
  }

  const rawBvid = query.bvid ?? getHeaderCaseInsensitive(reqHeaders, 'x-bili-bvid');
  const rawAid =
    (isDmSeg ? query.pid : undefined) ??
    query.aid ??
    getHeaderCaseInsensitive(reqHeaders, 'x-bili-aid');
  const rawCid =
    (isDmSeg ? query.oid : undefined) ??
    query.cid ??
    getHeaderCaseInsensitive(reqHeaders, 'x-bili-cid');
  const rawSegIdx =
    query.segment_index ?? getHeaderCaseInsensitive(reqHeaders, 'x-bili-segment-index');

  const cidBigInt = parsePositiveBigInt(rawCid);
  if (!cidBigInt) {
    return null;
  }

  let bvid: string | null = null;
  let aidBigInt: bigint | null = parsePositiveBigInt(rawAid);

  if (rawBvid && BVID_REGEX.test(rawBvid.trim())) {
    bvid = rawBvid.trim();
    if (!aidBigInt) {
      try {
        aidBigInt = bvidToAid(bvid);
      } catch {
        aidBigInt = null;
      }
    }
  } else if (aidBigInt) {
    try {
      bvid = aidToBvid(aidBigInt);
    } catch {
      bvid = null;
    }
  }

  if (!bvid || !aidBigInt || aidBigInt <= 0n) {
    return null;
  }

  const parsedSeg = parsePositiveBigInt(rawSegIdx);
  const segmentIndex = parsedSeg ? Number(parsedSeg) : 1;

  return {
    aid: aidBigInt.toString(),
    bvid,
    cid: cidBigInt.toString(),
    segmentIndex,
  };
}

/**
 * Defensive cross-check for DmSegMobileReply: if existing danmaku elements carry non-zero `oid`
 * (field 26 = cid), confirm they do not contradict the resolved request `cid`.
 */
function dmSegPayloadMatchesCid(resPayload: Uint8Array, expectedCid: string): boolean {
  if (resPayload.length === 0) return true;
  try {
    const fields = decodeFields(resPayload);
    for (const f of fields) {
      if (f.fieldNumber === 1 && f.wireType === WIRE_TYPE_BYTES && f.bytes && f.bytes.length > 0) {
        const elemFields = decodeFields(f.bytes);
        const elemOid = getLastVarint(elemFields, 26);
        if (elemOid !== undefined && elemOid > 0n) {
          return elemOid.toString() === expectedCid;
        }
      }
    }
  } catch {
    return true;
  }
  return true;
}

export async function handleSponsorBlockRequest(
  url: string,
  reqBody: unknown,
  config: PluginConfig,
  logger: Logger,
  reqHeaders?: Record<string, string>,
  now = Date.now()
): Promise<void> {
  if (!config.enableSponsorBlock) return;

  const pathname = extractUrlPathname(url);
  const isDmSeg = pathname === PATH_DM_SEG_MOBILE;
  const isViewProgress =
    pathname === PATH_VIEWUNITE_VIEW_PROGRESS || pathname === PATH_LEGACY_VIEW_PROGRESS;

  if (!isDmSeg && !isViewProgress) return;
  if (isDmSeg && !config.bsbDanmakuHint) return;

  const endpointKind: SponsorBlockEndpointKind = isDmSeg ? 'dm_seg' : 'view_progress';
  let identity: ResolvedVideoIdentity | null = null;
  if (isDmSeg) {
    const decoded = decodeDmSegMobileReq(reqBody);
    if (decoded) {
      try {
        identity = {
          aid: decoded.aid.toString(),
          bvid: aidToBvid(decoded.aid),
          cid: decoded.cid.toString(),
          segmentIndex: decoded.segmentIndex,
        };
      } catch (err) {
        logger.warn('Failed to convert aid to bvid:', err);
      }
    }
  } else {
    const decoded = decodeViewProgressReq(reqBody);
    if (decoded) {
      try {
        identity = {
          aid: decoded.aid.toString(),
          bvid: aidToBvid(decoded.aid),
          cid: decoded.cid.toString(),
          segmentIndex: 1,
        };
      } catch (err) {
        logger.warn('Failed to convert aid to bvid:', err);
      }
    }
  }

  if (!identity) {
    identity = resolveIdentityFromUrlOrHeaders(url, reqHeaders, isDmSeg);
  }
  if (!identity) {
    return;
  }

  // Record 1:1 request-scoped correlation keyed by (endpointKind, x-bili-trace-id)
  // BEFORE network prefetch so http-response can safely recover identity when Loon
  // omits binary $request.body in response phase, without ever mutating upstream headers.
  const traceId = extractValidTraceId(reqHeaders);
  if (traceId) {
    recordTraceIdentity(endpointKind, traceId, identity, now);
    logger.debug(`Recorded SponsorBlock trace mapping ${endpointKind}:${traceId} -> ${identity.bvid} (cid=${identity.cid})`);
  }

  // Warm the strictly (server, categories, bvid, cid)-keyed segment cache.
  // Never store any cross-request global unkeyed "latest video" pointer.
  await fetchSegmentsForVideo(config, identity.bvid, identity.cid, logger, now);
}

export async function handleSponsorBlockResponse(
  url: string,
  reqBody: unknown,
  resPayload: Uint8Array,
  config: PluginConfig,
  logger: Logger,
  reqHeaders?: Record<string, string>,
  now = Date.now()
): Promise<{ payload: Uint8Array; changed: boolean }> {
  if (!config.enableSponsorBlock) {
    return { payload: resPayload, changed: false };
  }

  const pathname = extractUrlPathname(url);
  const isViewUnite = pathname === PATH_VIEWUNITE_VIEW_PROGRESS;
  const isLegacyView = pathname === PATH_LEGACY_VIEW_PROGRESS;
  const isDmSeg = pathname === PATH_DM_SEG_MOBILE;

  if (!isViewUnite && !isLegacyView && !isDmSeg) {
    return { payload: resPayload, changed: false };
  }
  if (isDmSeg && !config.bsbDanmakuHint) {
    return { payload: resPayload, changed: false };
  }

  const endpointKind: SponsorBlockEndpointKind = isDmSeg ? 'dm_seg' : 'view_progress';
  const traceId = extractValidTraceId(reqHeaders);

  // Strictly resolve video identity & cid for THIS request only:
  // 1) Current $request.body (if binary Uint8Array is present)
  // 2) Exact 1:1 trace correlation via x-bili-trace-id in bsb:trace:v1 (consumed on match)
  // 3) Explicit URL query params or x-bili-bvid/aid/cid headers
  // If none are present/verifiable, safely degrade and return the original response untouched.
  let identity: ResolvedVideoIdentity | null = null;

  if (isDmSeg) {
    const direct = decodeDmSegMobileReq(reqBody);
    if (direct) {
      try {
        identity = {
          aid: direct.aid.toString(),
          bvid: aidToBvid(direct.aid),
          cid: direct.cid.toString(),
          segmentIndex: direct.segmentIndex,
        };
      } catch {
        identity = null;
      }
    }
  } else {
    const direct = decodeViewProgressReq(reqBody);
    if (direct) {
      try {
        identity = {
          aid: direct.aid.toString(),
          bvid: aidToBvid(direct.aid),
          cid: direct.cid.toString(),
          segmentIndex: 1,
        };
      } catch {
        identity = null;
      }
    }
  }

  if (identity && traceId) {
    // Clean up corresponding trace entry if both $request.body and traceId are present.
    consumeTraceIdentity(endpointKind, traceId, now);
  }

  if (!identity && traceId) {
    identity = consumeTraceIdentity(endpointKind, traceId, now);
    if (identity) {
      logger.debug(`Resolved SponsorBlock identity via trace ${endpointKind}:${traceId} -> ${identity.bvid} (cid=${identity.cid})`);
    }
  }

  if (!identity) {
    identity = resolveIdentityFromUrlOrHeaders(url, reqHeaders, isDmSeg);
  }

  if (!identity) {
    logger.info(`SponsorBlock skipped (no verifiable current-request bvid/cid or matching x-bili-trace-id) for ${url}`);
    return { payload: resPayload, changed: false };
  }

  if (isDmSeg && !dmSegPayloadMatchesCid(resPayload, identity.cid)) {
    logger.warn(
      `SponsorBlock aborted for DmSegMobile: response danmaku oid contradicts cid=${identity.cid}`
    );
    return { payload: resPayload, changed: false };
  }

  const segments = await fetchSegmentsForVideo(config, identity.bvid, identity.cid, logger, now);
  if (segments.length === 0) {
    return { payload: resPayload, changed: false };
  }

  let result: { payload: Uint8Array; changed: boolean };
  if (isViewUnite) {
    result = injectViewUniteViewProgress(resPayload, segments);
  } else if (isLegacyView) {
    result = injectLegacyViewProgress(resPayload, segments);
  } else {
    result = injectDmSegMobile(resPayload, segments, identity.segmentIndex, identity.cid);
  }

  if (result.changed && config.bsbNotify) {
    maybeNotifySponsorBlockHit(identity.bvid, identity.cid, segments, now);
  }

  return result;
}
