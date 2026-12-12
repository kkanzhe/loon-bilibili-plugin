import {
  notify,
  storeDelete,
  storeRead,
  storeWrite,
  type Logger,
  type PluginConfig,
} from '../loon/runtime.js';
import { unwrapGrpcFrame } from '../proto/grpc.js';
import { decodeFields, getLastVarint } from '../proto/wire.js';
import { aidToBvid, bvidToAid } from '../sponsorblock/bvid.js';
import {
  BSB_DM_PREFETCH_TIMEOUT_MS,
  BSB_DM_RESPONSE_TIMEOUT_MS,
  BSB_TIMEOUT_MS,
  fetchSegmentsForVideo,
  type SkipSegment,
} from '../sponsorblock/client.js';
import {
  extractFirstDmSegOid,
  formatTimestamp,
  getCategoryChapterLabel,
  injectDmSegMobile,
  injectLegacyViewProgress,
  injectViewUniteViewProgress,
  resolveMaxVideoDuration,
} from '../sponsorblock/injector.js';

export interface DecodedViewProgressReq {
  aid: bigint;
  cid: bigint;
}

export interface DecodedDmSegMobileReq {
  aid: bigint;
  cid: bigint;
  segmentIndex: number;
  windowStartMs?: number;
  windowEndMs?: number;
}

export interface ResolvedVideoIdentity {
  aid: string;
  bvid: string;
  cid: string;
  segmentIndex: number;
  windowStartMs?: number;
  windowEndMs?: number;
}

export type SponsorBlockEndpointKind = 'view_progress' | 'dm_seg';

interface ActiveSlotRecord extends ResolvedVideoIdentity {
  k: string;
  ts: number;
  consumed?: false;
  conflict?: false;
}

interface TombstoneSlotRecord {
  k: string;
  ts: number;
  consumed?: true;
  conflict?: true;
}

type StoredSlotRecord = ActiveSlotRecord | TombstoneSlotRecord;

interface TraceSlotPayload {
  e: StoredSlotRecord[];
  r?: number;
}

type NotifyDedupMap = Record<string, number>;

const BVID_REGEX = /^BV1[0-9A-Za-z]{9}$/;
export const TRACE_SLOT_PREFIX = 'bsb:tslot:v3:';
export const TRACE_SLOT_COUNT = 32;
export const MAX_RECORDS_PER_SLOT = 2;
const TRACE_TTL_MS = 60 * 1000;
const TRACE_FUTURE_SKEW_MS = 5 * 1000;
const TRACE_REJECT_MAX_AHEAD_MS = TRACE_TTL_MS + TRACE_FUTURE_SKEW_MS; // 65s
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

function hash32Fnv1a(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function makeTraceCompoundKey(endpointKind: SponsorBlockEndpointKind, traceId: string): string {
  return `${endpointKind}:${traceId}`;
}

export function getTraceSlotIndex(endpointKind: SponsorBlockEndpointKind, traceId: string): number {
  return hash32Fnv1a(makeTraceCompoundKey(endpointKind, traceId)) & (TRACE_SLOT_COUNT - 1);
}

export function makeTraceStorageKey(endpointKind: SponsorBlockEndpointKind, traceId: string): string {
  return `${TRACE_SLOT_PREFIX}${getTraceSlotIndex(endpointKind, traceId)}`;
}

function isValidTraceTimestamp(ts: unknown, now: number): ts is number {
  return (
    typeof ts === 'number' &&
    Number.isFinite(ts) &&
    ts <= now + TRACE_FUTURE_SKEW_MS &&
    now - ts < TRACE_TTL_MS
  );
}

function parseSlotRecordItem(rawItem: unknown, now: number): StoredSlotRecord | null {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return null;
  const rec = rawItem as Record<string, unknown>;
  if (typeof rec.k !== 'string' || rec.k.length === 0) return null;
  if (!isValidTraceTimestamp(rec.ts, now)) return null;

  if (rec.conflict === true) {
    return { k: rec.k, conflict: true, ts: rec.ts };
  }
  if (rec.consumed === true) {
    return { k: rec.k, consumed: true, ts: rec.ts };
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
    const out: ActiveSlotRecord = {
      k: rec.k,
      aid: rec.aid,
      bvid: rec.bvid,
      cid: rec.cid,
      segmentIndex: rec.segmentIndex,
      ts: rec.ts,
    };
    if (
      typeof rec.windowStartMs === 'number' &&
      typeof rec.windowEndMs === 'number' &&
      Number.isInteger(rec.windowStartMs) &&
      Number.isInteger(rec.windowEndMs) &&
      rec.windowStartMs >= 0 &&
      rec.windowEndMs > rec.windowStartMs
    ) {
      out.windowStartMs = rec.windowStartMs;
      out.windowEndMs = rec.windowEndMs;
    }
    return out;
  }
  return null;
}

function parseAndFilterSlot(
  raw: string | null,
  now: number
): { entries: StoredSlotRecord[]; rejectedUntil?: number; hadData: boolean; dirty: boolean } {
  if (raw === null) {
    return { entries: [], rejectedUntil: undefined, hadData: false, dirty: false };
  }
  if (raw.length === 0) {
    return { entries: [], rejectedUntil: undefined, hadData: true, dirty: true };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    let rawEntries: unknown[];
    let rawRejectedUntil: unknown;
    let dirty = false;

    if (Array.isArray(parsed)) {
      rawEntries = parsed;
      rawRejectedUntil = undefined;
      dirty = true;
    } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as TraceSlotPayload).e)) {
      rawEntries = (parsed as TraceSlotPayload).e;
      rawRejectedUntil = (parsed as TraceSlotPayload).r;
    } else {
      return { entries: [], rejectedUntil: undefined, hadData: true, dirty: true };
    }

    const entries: StoredSlotRecord[] = [];
    const seen = new Set<string>();
    for (const item of rawEntries) {
      const valid = parseSlotRecordItem(item, now);
      if (!valid || seen.has(valid.k)) {
        dirty = true;
        continue;
      }
      seen.add(valid.k);
      entries.push(valid);
    }

    let rejectedUntil: number | undefined;
    if (
      typeof rawRejectedUntil === 'number' &&
      Number.isFinite(rawRejectedUntil) &&
      rawRejectedUntil > now &&
      rawRejectedUntil <= now + TRACE_REJECT_MAX_AHEAD_MS
    ) {
      rejectedUntil = rawRejectedUntil;
    } else if (rawRejectedUntil !== undefined) {
      dirty = true;
    }

    return { entries, rejectedUntil, hadData: true, dirty };
  } catch {
    return { entries: [], rejectedUntil: undefined, hadData: true, dirty: true };
  }
}

function writeOrDeleteSlot(
  slotKey: string,
  entries: StoredSlotRecord[],
  rejectedUntil?: number
): boolean {
  if (entries.length === 0 && rejectedUntil === undefined) {
    return storeDelete(slotKey);
  }
  const payload: TraceSlotPayload =
    rejectedUntil !== undefined ? { e: entries, r: rejectedUntil } : { e: entries };
  return storeWrite(slotKey, JSON.stringify(payload));
}

function identitiesEqual(a: ResolvedVideoIdentity, b: ResolvedVideoIdentity): boolean {
  return (
    a.aid === b.aid &&
    a.bvid === b.bvid &&
    a.cid === b.cid &&
    a.segmentIndex === b.segmentIndex &&
    a.windowStartMs === b.windowStartMs &&
    a.windowEndMs === b.windowEndMs
  );
}

/**
 * Lightweight sweep across the other 31 fixed slots to physically delete expired slots
 * via Loon's official `$persistentStore.write(null, key)` contract.
 */
function sweepExpiredOtherSlots(skipSlot: number, now: number): void {
  for (let s = 0; s < TRACE_SLOT_COUNT; s += 1) {
    if (s === skipSlot) continue;
    const slotKey = `${TRACE_SLOT_PREFIX}${s}`;
    const raw = storeRead(slotKey);
    if (raw === null) continue;
    const parsed = parseAndFilterSlot(raw, now);
    if (parsed.entries.length === 0 && parsed.rejectedUntil === undefined) {
      storeDelete(slotKey);
    } else if (parsed.dirty) {
      writeOrDeleteSlot(slotKey, parsed.entries, parsed.rejectedUntil);
    }
  }
}

export function recordTraceIdentity(
  endpointKind: SponsorBlockEndpointKind,
  traceId: string,
  identity: ResolvedVideoIdentity,
  now = Date.now()
): void {
  const compoundKey = makeTraceCompoundKey(endpointKind, traceId);
  const slotIdx = getTraceSlotIndex(endpointKind, traceId);
  const slotKey = `${TRACE_SLOT_PREFIX}${slotIdx}`;

  sweepExpiredOtherSlots(slotIdx, now);

  const parsed = parseAndFilterSlot(storeRead(slotKey), now);
  const entries = [...parsed.entries];
  const rejectedUntil = parsed.rejectedUntil;
  const existingIdx = entries.findIndex((r) => r.k === compoundKey);

  // Case A: compoundKey is already tracked in this slot (active, consumed, or conflict).
  if (existingIdx !== -1) {
    const existing = entries[existingIdx]!;
    if (
      existing.conflict === true ||
      existing.consumed === true ||
      !identitiesEqual(existing as ActiveSlotRecord, identity)
    ) {
      // Conflicting identity or post-consume reuse under same traceId:
      // erase identity fields and persist conflict tombstone; if write fails,
      // physically delete the slot so stale identity can never be used.
      entries[existingIdx] = { k: compoundKey, conflict: true, ts: now };
      const ok = writeOrDeleteSlot(slotKey, entries, rejectedUntil);
      if (!ok) {
        storeDelete(slotKey);
      }
      return;
    }

    // Legitimate retry of exact same unconsumed request: refresh timestamp
    const refreshed: ActiveSlotRecord = {
      k: compoundKey,
      aid: identity.aid,
      bvid: identity.bvid,
      cid: identity.cid,
      segmentIndex: identity.segmentIndex,
      ts: now,
    };
    if (identity.windowStartMs !== undefined && identity.windowEndMs !== undefined) {
      refreshed.windowStartMs = identity.windowStartMs;
      refreshed.windowEndMs = identity.windowEndMs;
    }
    entries[existingIdx] = refreshed;
    writeOrDeleteSlot(slotKey, entries, rejectedUntil);
    return;
  }

  // Case B: compoundKey is NOT yet in entries.
  // Never evict any unexpired record/tombstone when full, and never admit new keys while
  // the slot is within a rejection protection window (prevents a previously rejected trace
  // from being admitted later and cross-binding to a late response).
  if (entries.length >= MAX_RECORDS_PER_SLOT || rejectedUntil !== undefined) {
    const nextRejectedUntil = Math.max(rejectedUntil ?? 0, now + TRACE_TTL_MS);
    writeOrDeleteSlot(slotKey, entries, nextRejectedUntil);
    return;
  }

  const created: ActiveSlotRecord = {
    k: compoundKey,
    aid: identity.aid,
    bvid: identity.bvid,
    cid: identity.cid,
    segmentIndex: identity.segmentIndex,
    ts: now,
  };
  if (identity.windowStartMs !== undefined && identity.windowEndMs !== undefined) {
    created.windowStartMs = identity.windowStartMs;
    created.windowEndMs = identity.windowEndMs;
  }
  entries.push(created);
  writeOrDeleteSlot(slotKey, entries, undefined);
}

export function consumeTraceIdentity(
  endpointKind: SponsorBlockEndpointKind,
  traceId: string,
  now = Date.now()
): ResolvedVideoIdentity | null {
  const compoundKey = makeTraceCompoundKey(endpointKind, traceId);
  const slotKey = makeTraceStorageKey(endpointKind, traceId);
  const raw = storeRead(slotKey);
  if (raw === null) {
    return null;
  }

  const parsed = parseAndFilterSlot(raw, now);
  const entries = [...parsed.entries];
  const rejectedUntil = parsed.rejectedUntil;
  const idx = entries.findIndex((r) => r.k === compoundKey);

  if (idx === -1) {
    // Target record expired or absent: physically clean/delete slot if dirty or now empty.
    if (parsed.dirty || (entries.length === 0 && rejectedUntil === undefined)) {
      writeOrDeleteSlot(slotKey, entries, rejectedUntil);
    }
    return null;
  }

  const existing = entries[idx]!;
  if (existing.conflict === true || existing.consumed === true) {
    if (parsed.dirty) {
      writeOrDeleteSlot(slotKey, entries, rejectedUntil);
    }
    return null;
  }

  const active = existing as ActiveSlotRecord;
  const resolved: ResolvedVideoIdentity = {
    aid: active.aid,
    bvid: active.bvid,
    cid: active.cid,
    segmentIndex: active.segmentIndex,
  };
  if (active.windowStartMs !== undefined && active.windowEndMs !== undefined) {
    resolved.windowStartMs = active.windowStartMs;
    resolved.windowEndMs = active.windowEndMs;
  }

  // Wipe video identity fields in place and keep only consumed tombstone + original ts.
  entries[idx] = { k: compoundKey, consumed: true, ts: active.ts };
  const marked = writeOrDeleteSlot(slotKey, entries, rejectedUntil);
  if (!marked) {
    return null;
  }

  return resolved;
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
  if (entries.length === 0) {
    storeDelete(NOTIFY_STORE_KEY);
    return;
  }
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
  const resolvedDuration = resolveMaxVideoDuration(segments);
  const effectiveSegments: Array<{ start: number; end: number; category: string }> = [];
  for (const seg of segments) {
    if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) continue;
    const start = Math.max(0, seg.start);
    const end = resolvedDuration !== undefined ? Math.min(resolvedDuration, seg.end) : seg.end;
    if (end - start >= 1) {
      effectiveSegments.push({ start, end, category: seg.category });
    }
  }
  if (effectiveSegments.length === 0) return;
  const dedupKey = `${bvid}:${cid}`;
  const map = readNotifyDedupMap(now);
  if (map[dedupKey] !== undefined) {
    return;
  }

  const first = effectiveSegments[0]!;
  let content: string;
  if (effectiveSegments.length === 1) {
    content = `已标记 ${getCategoryChapterLabel(first.category)} ${formatTimestamp(first.start)}→${formatTimestamp(
      first.end
    )}，开启弹幕可点击空降或拖动进度条跳过`;
  } else {
    const preview = effectiveSegments
      .slice(0, 3)
      .map((s) => `${getCategoryChapterLabel(s.category)} ${formatTimestamp(s.start)}→${formatTimestamp(s.end)}`)
      .join(' · ');
    const suffix = effectiveSegments.length > 3 ? ` 等 ${effectiveSegments.length} 处` : '';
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
    const ps = getLastVarint(fields, 6); // pull_mode=1 range start (ms)
    const pe = getLastVarint(fields, 7); // pull_mode=1 range end (ms)
    const pullMode = getLastVarint(fields, 8);
    if (dmType !== 1n || !pid || pid <= 0n || !oid || oid <= 0n) return null;
    const segmentIndex = segIdx >= 1n ? Number(segIdx) : 1;
    const result: DecodedDmSegMobileReq = { aid: pid, cid: oid, segmentIndex };
    if (pullMode === 1n && ps !== undefined && pe !== undefined && pe > ps && pe <= 86_400_000n) {
      result.windowStartMs = Number(ps);
      result.windowEndMs = Number(pe);
    }
    return result;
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
 * Uses zero-allocation wire scanning so 10,000+ danmaku responses never spike memory or latency.
 */
function dmSegPayloadMatchesCid(resPayload: Uint8Array, expectedCid: string): boolean {
  if (resPayload.length === 0) return true;
  const firstOid = extractFirstDmSegOid(resPayload);
  return firstOid === null || firstOid === expectedCid;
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
          ...(decoded.windowStartMs !== undefined && decoded.windowEndMs !== undefined
            ? { windowStartMs: decoded.windowStartMs, windowEndMs: decoded.windowEndMs }
            : {}),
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
  // Use a tighter timeout on DmSegMobile so danmaku delivery is never delayed past Bilibili's gRPC deadline.
  await fetchSegmentsForVideo(
    config,
    identity.bvid,
    identity.cid,
    logger,
    now,
    isDmSeg ? BSB_DM_PREFETCH_TIMEOUT_MS : BSB_TIMEOUT_MS
  );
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
          ...(direct.windowStartMs !== undefined && direct.windowEndMs !== undefined
            ? { windowStartMs: direct.windowStartMs, windowEndMs: direct.windowEndMs }
            : {}),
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

  const segments = await fetchSegmentsForVideo(
    config,
    identity.bvid,
    identity.cid,
    logger,
    now,
    isDmSeg ? BSB_DM_RESPONSE_TIMEOUT_MS : BSB_TIMEOUT_MS
  );
  if (segments.length === 0) {
    return { payload: resPayload, changed: false };
  }

  let result: { payload: Uint8Array; changed: boolean };
  if (isViewUnite) {
    result = injectViewUniteViewProgress(resPayload, segments);
  } else if (isLegacyView) {
    result = injectLegacyViewProgress(resPayload, segments);
  } else {
    result = injectDmSegMobile(
      resPayload,
      segments,
      identity.segmentIndex,
      identity.cid,
      Math.floor(now / 1000),
      {
        returnJump: config.bsbReturnJump,
        windowStartMs: identity.windowStartMs,
        windowEndMs: identity.windowEndMs,
      }
    );
  }

  if (result.changed && config.bsbNotify) {
    maybeNotifySponsorBlockHit(identity.bvid, identity.cid, segments, now);
  }

  return result;
}
