import type { Logger, PluginConfig } from '../loon/runtime.js';
import { unwrapGrpcFrame } from '../proto/grpc.js';
import { decodeFields, getFirstVarint } from '../proto/wire.js';
import { aidToBvid } from '../sponsorblock/bvid.js';
import {
  fetchSegmentsForVideo,
  readLatestContext,
  writeLatestContext,
  type LatestContextKind,
} from '../sponsorblock/client.js';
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

export function decodeViewProgressReq(reqBody: unknown): DecodedViewProgressReq | null {
  const frame = unwrapGrpcFrame(reqBody);
  if (!frame || frame.payload.length === 0) return null;
  try {
    const fields = decodeFields(frame.payload);
    const aid = getFirstVarint(fields, 1);
    const cid = getFirstVarint(fields, 2) ?? 0n;
    if (!aid || aid <= 0n) return null;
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
    const pid = getFirstVarint(fields, 1); // aid
    const oid = getFirstVarint(fields, 2) ?? 0n; // cid
    const dmType = getFirstVarint(fields, 3); // 1 = video danmaku
    const segIdx = getFirstVarint(fields, 4) ?? 1n;
    if (dmType !== 1n || !pid || pid <= 0n) return null;
    const segmentIndex = segIdx >= 1n ? Number(segIdx) : 1;
    return { aid: pid, cid: oid, segmentIndex };
  } catch {
    return null;
  }
}

export async function handleSponsorBlockRequest(
  url: string,
  reqBody: unknown,
  config: PluginConfig,
  logger: Logger
): Promise<void> {
  if (!config.enableSponsorBlock) return;

  const isDmSeg = url.includes('/bilibili.community.service.dm.v1.DM/DmSegMobile');
  const isViewProgress =
    url.includes('/bilibili.app.viewunite.v1.View/ViewProgress') ||
    url.includes('/bilibili.app.view.v1.View/ViewProgress');

  if (!isDmSeg && !isViewProgress) return;
  if (isDmSeg && !config.bsbDanmakuHint) return;

  let kind: LatestContextKind;
  let aid: bigint;
  let cid: bigint;
  let segmentIndex: number | undefined;

  if (isDmSeg) {
    const decoded = decodeDmSegMobileReq(reqBody);
    if (!decoded) return;
    kind = 'dmseg';
    aid = decoded.aid;
    cid = decoded.cid;
    segmentIndex = decoded.segmentIndex;
  } else {
    const decoded = decodeViewProgressReq(reqBody);
    if (!decoded) return;
    kind = 'viewprogress';
    aid = decoded.aid;
    cid = decoded.cid;
  }

  let bvid: string;
  try {
    bvid = aidToBvid(aid);
  } catch (err) {
    logger.warn('Failed to convert aid to bvid:', err);
    return;
  }

  const cidStr = cid.toString();
  writeLatestContext(kind, {
    bvid,
    aid: aid.toString(),
    cid: cidStr,
    segmentIndex,
    ts: Date.now(),
  });

  await fetchSegmentsForVideo(config, bvid, cidStr, logger);
}

export async function handleSponsorBlockResponse(
  url: string,
  reqBody: unknown,
  resPayload: Uint8Array,
  config: PluginConfig,
  logger: Logger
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

  let bvid: string | null = null;
  let cid = '0';
  let segmentIndex = 1;

  if (isDmSeg) {
    const direct = decodeDmSegMobileReq(reqBody);
    if (direct) {
      try {
        bvid = aidToBvid(direct.aid);
        cid = direct.cid.toString();
        segmentIndex = direct.segmentIndex;
      } catch {
        bvid = null;
      }
    }
    if (!bvid) {
      const latest = readLatestContext('dmseg');
      if (latest) {
        bvid = latest.bvid;
        cid = latest.cid;
        segmentIndex = latest.segmentIndex ?? 1;
      }
    }
  } else {
    const direct = decodeViewProgressReq(reqBody);
    if (direct) {
      try {
        bvid = aidToBvid(direct.aid);
        cid = direct.cid.toString();
      } catch {
        bvid = null;
      }
    }
    if (!bvid) {
      const latest = readLatestContext('viewprogress');
      if (latest) {
        bvid = latest.bvid;
        cid = latest.cid;
      }
    }
  }

  if (!bvid) {
    logger.debug(`SponsorBlock skipped (no bvid context) for ${url}`);
    return { payload: resPayload, changed: false };
  }

  const segments = await fetchSegmentsForVideo(config, bvid, cid, logger);
  if (segments.length === 0) {
    return { payload: resPayload, changed: false };
  }

  if (isViewUnite) {
    return injectViewUniteViewProgress(resPayload, segments);
  }
  if (isLegacyView) {
    return injectLegacyViewProgress(resPayload, segments);
  }
  return injectDmSegMobile(resPayload, segments, segmentIndex, cid);
}
