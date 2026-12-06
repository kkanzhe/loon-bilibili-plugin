import type { Logger, PluginConfig } from '../loon/runtime.js';
import { unwrapGrpcFrame } from '../proto/grpc.js';
import { decodeFields, getLastVarint, WIRE_TYPE_BYTES } from '../proto/wire.js';
import { aidToBvid } from '../sponsorblock/bvid.js';
import { fetchSegmentsForVideo } from '../sponsorblock/client.js';
import {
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
  bvid: string;
  cid: string;
  segmentIndex: number;
}

const BVID_REGEX = /^BV1[0-9A-Za-z]{9}$/;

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
 * Never consults any cross-request global cache.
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
  if (rawBvid && BVID_REGEX.test(rawBvid.trim())) {
    bvid = rawBvid.trim();
  } else {
    const aidBigInt = parsePositiveBigInt(rawAid);
    if (aidBigInt) {
      try {
        bvid = aidToBvid(aidBigInt);
      } catch {
        bvid = null;
      }
    }
  }

  if (!bvid) {
    return null;
  }

  const parsedSeg = parsePositiveBigInt(rawSegIdx);
  const segmentIndex = parsedSeg ? Number(parsedSeg) : 1;

  return {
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
  reqHeaders?: Record<string, string>
): Promise<void> {
  if (!config.enableSponsorBlock) return;

  const isDmSeg = url.includes('/bilibili.community.service.dm.v1.DM/DmSegMobile');
  const isViewProgress =
    url.includes('/bilibili.app.viewunite.v1.View/ViewProgress') ||
    url.includes('/bilibili.app.view.v1.View/ViewProgress');

  if (!isDmSeg && !isViewProgress) return;
  if (isDmSeg && !config.bsbDanmakuHint) return;

  let identity: ResolvedVideoIdentity | null = null;
  if (isDmSeg) {
    const decoded = decodeDmSegMobileReq(reqBody);
    if (decoded) {
      try {
        identity = {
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

  // Only warm the strictly (server, categories, bvid, cid)-keyed segment cache.
  // Never store any cross-request global "latest video" pointer.
  await fetchSegmentsForVideo(config, identity.bvid, identity.cid, logger);
}

export async function handleSponsorBlockResponse(
  url: string,
  reqBody: unknown,
  resPayload: Uint8Array,
  config: PluginConfig,
  logger: Logger,
  reqHeaders?: Record<string, string>
): Promise<{ payload: Uint8Array; changed: boolean }> {
  if (!config.enableSponsorBlock) {
    return { payload: resPayload, changed: false };
  }

  const isViewUnite = url.includes('/bilibili.app.viewunite.v1.View/ViewProgress');
  const isLegacyView = url.includes('/bilibili.app.view.v1.View/ViewProgress');
  const isDmSeg = url.includes('/bilibili.community.service.dm.v1.DM/DmSegMobile');

  if (!isViewUnite && !isLegacyView && !isDmSeg) {
    return { payload: resPayload, changed: false };
  }
  if (isDmSeg && !config.bsbDanmakuHint) {
    return { payload: resPayload, changed: false };
  }

  // Strictly resolve video identity & cid from the current request itself.
  // If absent or unverifiable, safely degrade and return the original response untouched.
  let identity: ResolvedVideoIdentity | null = null;

  if (isDmSeg) {
    const direct = decodeDmSegMobileReq(reqBody);
    if (direct) {
      try {
        identity = {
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
          bvid: aidToBvid(direct.aid),
          cid: direct.cid.toString(),
          segmentIndex: 1,
        };
      } catch {
        identity = null;
      }
    }
  }

  if (!identity) {
    identity = resolveIdentityFromUrlOrHeaders(url, reqHeaders, isDmSeg);
  }

  if (!identity) {
    logger.debug(`SponsorBlock skipped (no verifiable current-request bvid/cid) for ${url}`);
    return { payload: resPayload, changed: false };
  }

  if (isDmSeg && !dmSegPayloadMatchesCid(resPayload, identity.cid)) {
    logger.warn(
      `SponsorBlock aborted for DmSegMobile: response danmaku oid contradicts cid=${identity.cid}`
    );
    return { payload: resPayload, changed: false };
  }

  const segments = await fetchSegmentsForVideo(config, identity.bvid, identity.cid, logger);
  if (segments.length === 0) {
    return { payload: resPayload, changed: false };
  }

  if (isViewUnite) {
    return injectViewUniteViewProgress(resPayload, segments);
  }
  if (isLegacyView) {
    return injectLegacyViewProgress(resPayload, segments);
  }
  return injectDmSegMobile(resPayload, segments, identity.segmentIndex, identity.cid);
}
