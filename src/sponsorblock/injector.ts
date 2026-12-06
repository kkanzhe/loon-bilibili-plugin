import {
  decodeFields,
  encodeFields,
  getLastString,
  getLastVarint,
  getMergedMessageFields,
  makeMessageField,
  makeStringField,
  makeVarintField,
  removeFields,
  setOrReplaceField,
  WIRE_TYPE_BYTES,
  type ProtoField,
} from '../proto/wire.js';
import {
  CATEGORY_META,
  DEFAULT_CATEGORY_META,
  getCategoryChapterLabel,
  getCategoryDanmakuColor,
  getCategoryLabel,
  getCategoryMeta,
} from './categories.js';
import type { SkipSegment } from './client.js';

export {
  CATEGORY_META,
  DEFAULT_CATEGORY_META,
  getCategoryChapterLabel,
  getCategoryDanmakuColor,
  getCategoryLabel,
  getCategoryMeta,
};

export interface VideoPointData {
  type: number;
  from: number;
  to: number;
  content: string;
  cover: string;
  extraFields?: ProtoField[];
}

export interface InjectDmSegMobileOptions {
  returnJump?: boolean;
  videoDuration?: number;
}

export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
  if (hrs > 0) {
    return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
  }
  return `${pad2(mins)}:${pad2(secs)}`;
}

function decodeVideoPoint(bytes: Uint8Array): VideoPointData | null {
  try {
    const fields = decodeFields(bytes);
    const type = Number(getLastVarint(fields, 1) ?? 2n);
    const from = Number(getLastVarint(fields, 2) ?? 0n);
    const to = Number(getLastVarint(fields, 3) ?? 0n);
    const content = getLastString(fields, 4) ?? '';
    const cover = getLastString(fields, 5) ?? '';
    const extraFields = fields.filter((f) => f.fieldNumber > 5);
    return { type, from, to, content, cover, extraFields };
  } catch {
    return null;
  }
}

export function encodeVideoPoint(point: VideoPointData): ProtoField[] {
  const fields: ProtoField[] = [
    // WireType 0 (varint) for type (int32), from (int64), to (int64)
    makeVarintField(1, point.type),
    makeVarintField(2, Math.max(0, Math.floor(point.from))),
    makeVarintField(3, Math.max(0, Math.floor(point.to))),
    makeStringField(4, point.content),
    makeStringField(5, point.cover),
  ];
  if (point.extraFields && point.extraFields.length > 0) {
    fields.push(...point.extraFields);
  }
  return fields;
}

export function resolveMaxVideoDuration(
  segments: readonly SkipSegment[],
  explicitDuration?: number
): number | undefined {
  if (explicitDuration !== undefined && Number.isFinite(explicitDuration) && explicitDuration > 0) {
    return explicitDuration;
  }
  let maxDuration = 0;
  for (const seg of segments) {
    if (
      seg.videoDuration !== undefined &&
      Number.isFinite(seg.videoDuration) &&
      seg.videoDuration > maxDuration
    ) {
      maxDuration = seg.videoDuration;
    }
  }
  return maxDuration > 0 ? maxDuration : undefined;
}

interface CategorizedVideoPoint extends VideoPointData {
  category: string;
}

function normalizeSponsorBlockPoints(
  segments: readonly SkipSegment[],
  durationSec: number
): VideoPointData[] {
  const rawPoints: CategorizedVideoPoint[] = [];

  for (const seg of segments) {
    if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) {
      continue;
    }
    const start = Math.max(0, seg.start);
    let end = seg.end;
    if (durationSec >= 1) {
      end = Math.min(durationSec, end);
    }
    if (end - start < 1) {
      continue;
    }

    const from = Math.max(0, Math.floor(start));
    let to = Math.max(from + 1, Math.ceil(end));
    if (durationSec >= 1) {
      to = Math.min(durationSec, to);
    }
    if (to <= from) {
      continue;
    }

    rawPoints.push({
      type: 2,
      from,
      to,
      content: getCategoryChapterLabel(seg.category),
      cover: '',
      category: seg.category,
    });
  }

  rawPoints.sort((a, b) => a.from - b.from || a.to - b.to);

  // Merge overlapping/adjacent integer-second intervals ONLY when categories match.
  // When different categories overlap by 1s after floor/ceil rounding (e.g. intro [0, 30.1] -> [0, 31]
  // and sponsor [30.2, 60] -> [30, 60]), align the later category's start to prev.to so both
  // categories survive in strictly increasing, non-overlapping order.
  const merged: CategorizedVideoPoint[] = [];
  for (const pt of rawPoints) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...pt });
      continue;
    }

    if (pt.category === prev.category && pt.from <= prev.to) {
      if (pt.to > prev.to) {
        prev.to = pt.to;
      }
      continue;
    }

    if (pt.from >= prev.to) {
      merged.push({ ...pt });
      continue;
    }

    const alignedFrom = prev.to;
    if (pt.to > alignedFrom) {
      merged.push({ ...pt, from: alignedFrom });
    }
  }

  return merged.map(({ category: _category, ...point }) => point);
}

export function mergeVideoPoints(
  existingPoints: readonly VideoPointData[],
  segments: readonly SkipSegment[],
  videoDuration?: number
): VideoPointData[] {
  const resolvedDuration = resolveMaxVideoDuration(segments, videoDuration);
  const durationSec = resolvedDuration !== undefined ? Math.floor(resolvedDuration) : 0;
  const sbPoints = normalizeSponsorBlockPoints(segments, durationSec);

  if (sbPoints.length === 0) {
    return existingPoints.map((p) => ({ ...p }));
  }

  if (existingPoints.length === 0) {
    // Build continuous chapters starting from 0 so Bilibili iOS renders progress-bar segments
    // even on videos without UP-authored chapters.
    const continuous: VideoPointData[] = [];
    let cursor = 0;
    for (const sb of sbPoints) {
      if (sb.from > cursor) {
        continuous.push({
          type: 2,
          from: cursor,
          to: sb.from,
          content: '正片',
          cover: '',
        });
      }
      const effectiveFrom = Math.max(cursor, sb.from);
      if (sb.to > effectiveFrom) {
        continuous.push({ ...sb, from: effectiveFrom });
        cursor = sb.to;
      }
    }
    if (durationSec > cursor) {
      continuous.push({
        type: 2,
        from: cursor,
        to: durationSec,
        content: '正片',
        cover: '',
      });
    }
    return continuous;
  }

  // Splice normalized non-overlapping SponsorBlock intervals into existing UP chapters.
  let remaining: VideoPointData[] = existingPoints.map((p) => ({ ...p }));
  for (const sb of sbPoints) {
    const nextRemaining: VideoPointData[] = [];
    for (const cur of remaining) {
      if (cur.to <= sb.from || cur.from >= sb.to) {
        nextRemaining.push(cur);
      } else {
        if (cur.from < sb.from) {
          nextRemaining.push({ ...cur, to: sb.from });
        }
        if (cur.to > sb.to) {
          nextRemaining.push({ ...cur, from: sb.to });
        }
      }
    }
    remaining = nextRemaining;
  }

  const combined = [...remaining, ...sbPoints].filter((p) => p.to > p.from);
  combined.sort((a, b) => a.from - b.from || a.to - b.to);
  return combined;
}

function replaceVideoPointList(
  containerFields: readonly ProtoField[],
  pointsFieldNumber: number,
  permanentFieldNumber: number,
  segments: readonly SkipSegment[],
  videoDuration?: number
): { fields: ProtoField[]; changed: boolean } {
  const resolvedDuration = resolveMaxVideoDuration(segments, videoDuration);
  const durationSec = resolvedDuration !== undefined ? Math.floor(resolvedDuration) : 0;
  if (normalizeSponsorBlockPoints(segments, durationSec).length === 0) {
    return { fields: [...containerFields], changed: false };
  }

  const existing: VideoPointData[] = [];
  for (const f of containerFields) {
    if (f.fieldNumber === pointsFieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
      const parsed = decodeVideoPoint(f.bytes);
      if (parsed && parsed.to > parsed.from) {
        existing.push(parsed);
      }
    }
  }

  const merged = mergeVideoPoints(existing, segments, videoDuration);
  const withoutOldPoints = removeFields(containerFields, [pointsFieldNumber]).fields;
  const withNewPoints = [
    ...withoutOldPoints,
    ...merged.map((pt) => makeMessageField(pointsFieldNumber, encodeVideoPoint(pt))),
  ];
  return {
    fields: setOrReplaceField(withNewPoints, permanentFieldNumber, makeVarintField(permanentFieldNumber, 1)),
    changed: true,
  };
}

export function injectViewUniteViewProgress(
  payload: Uint8Array,
  segments: readonly SkipSegment[],
  videoDuration?: number
): { payload: Uint8Array; changed: boolean } {
  if (segments.length === 0) {
    return { payload, changed: false };
  }

  // Preserve ALL root fields (including field 4 `dm` with #VOTE#/AttentionCard/unknown fields).
  // Merge ALL wire instances of field 1 (`video_guide`) and field 2 (`video_point`) so
  // chapters, materials, cards, and unknown fields across split instances survive untouched.
  const rootFields = decodeFields(payload);
  const videoGuideFields = getMergedMessageFields(rootFields, 1).fields;
  const videoPointFields = getMergedMessageFields(videoGuideFields, 2).fields;

  // Inside video_point: field 1 = repeated VideoPoint points, field 3 = bool point_permanent
  const updatedVideoPoint = replaceVideoPointList(videoPointFields, 1, 3, segments, videoDuration);
  if (!updatedVideoPoint.changed) {
    return { payload, changed: false };
  }

  const updatedVideoGuide = setOrReplaceField(
    videoGuideFields,
    2,
    makeMessageField(2, updatedVideoPoint.fields)
  );
  const updatedRoot = setOrReplaceField(
    rootFields,
    1,
    makeMessageField(1, updatedVideoGuide)
  );

  return { payload: encodeFields(updatedRoot), changed: true };
}

export function injectLegacyViewProgress(
  payload: Uint8Array,
  segments: readonly SkipSegment[],
  videoDuration?: number
): { payload: Uint8Array; changed: boolean } {
  if (segments.length === 0) {
    return { payload, changed: false };
  }

  // Legacy view.v1.ViewProgressReply: preserve field 1 (`video_guide`) and all other fields;
  // only update field 4 (`points`) and field 6 (`point_permanent`).
  const rootFields = decodeFields(payload);
  const updatedRoot = replaceVideoPointList(rootFields, 4, 6, segments, videoDuration);
  if (!updatedRoot.changed) {
    return { payload, changed: false };
  }
  return { payload: encodeFields(updatedRoot.fields), changed: true };
}

const SEGMENT_WINDOW_MS = 360000; // 6 minutes per danmaku segment
const REMINDER_INTERVAL_MS = 6000;
const REMINDER_END_GUARD_MS = 3000;
const RETURN_END_MARGIN_MS = 1000; // Keep end-of-video return danmaku inside playable timeline
const MAX_REMINDERS_PER_SEGMENT = 3;
const AIRBORNE_DANMAKU_ATTR = 1048576; // 1 << 20
const AIRBORNE_DANMAKU_FONTSIZE = 36; // Large Bilibili danmaku font for low-opacity visibility
const FORWARD_DANMAKU_ID_BASE = 900000000000000000n;
const RETURN_DANMAKU_ID_BASE = 910000000000000000n;

function collectExistingDanmakuIds(replyFields: readonly ProtoField[]): Set<string> {
  const ids = new Set<string>();
  for (const f of replyFields) {
    if (f.fieldNumber !== 1 || f.wireType !== WIRE_TYPE_BYTES || !f.bytes || f.bytes.length === 0) {
      continue;
    }
    try {
      const elemFields = decodeFields(f.bytes);
      const idNum = getLastVarint(elemFields, 1);
      if (idNum !== undefined && idNum > 0n) {
        ids.add(idNum.toString());
      }
      const idStr = getLastString(elemFields, 12);
      if (idStr) {
        ids.add(idStr);
      }
    } catch {
      // Ignore malformed element
    }
  }
  return ids;
}

export function injectDmSegMobile(
  payload: Uint8Array,
  segments: readonly SkipSegment[],
  segmentIndex: number,
  cid: string,
  nowSec = Math.floor(Date.now() / 1000),
  options?: InjectDmSegMobileOptions
): { payload: Uint8Array; changed: boolean } {
  if (segments.length === 0) {
    return { payload, changed: false };
  }

  const returnJump = options?.returnJump === true;
  const resolvedDuration = resolveMaxVideoDuration(segments, options?.videoDuration);
  const durationMs = resolvedDuration !== undefined ? Math.floor(resolvedDuration * 1000) : undefined;
  const idx = segmentIndex >= 1 ? Math.floor(segmentIndex) : 1;
  const windowStartMs = (idx - 1) * SEGMENT_WINDOW_MS;
  const windowEndMs = idx * SEGMENT_WINDOW_MS;

  interface PlannedDanmaku {
    kind: 'forward' | 'return';
    id: bigint;
    progressMs: number;
    targetMs: number;
    category: string;
    targetSec: number;
  }

  const planned: PlannedDanmaku[] = [];
  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx]!;
    if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) {
      continue;
    }

    const effectiveStart = Math.max(0, seg.start);
    let effectiveEnd = seg.end;
    if (resolvedDuration !== undefined) {
      effectiveEnd = Math.min(resolvedDuration, effectiveEnd);
    }
    if (effectiveEnd - effectiveStart < 1) {
      continue;
    }

    const startMs = Math.max(0, Math.floor(effectiveStart * 1000));
    let endMs = Math.floor(effectiveEnd * 1000);
    if (durationMs !== undefined) {
      endMs = Math.min(durationMs, endMs);
    }
    if (endMs - startMs < 1000) {
      continue;
    }

    for (let k = 0; k < MAX_REMINDERS_PER_SEGMENT; k += 1) {
      const progressMs = startMs + k * REMINDER_INTERVAL_MS;
      if (k > 0 && progressMs > endMs - REMINDER_END_GUARD_MS) {
        break;
      }
      if (progressMs >= windowStartMs && progressMs < windowEndMs) {
        const id =
          FORWARD_DANMAKU_ID_BASE +
          BigInt(progressMs) * 1000n +
          BigInt(segIdx * 10 + k);
        planned.push({
          kind: 'forward',
          id,
          progressMs,
          targetMs: endMs,
          category: seg.category,
          targetSec: effectiveEnd,
        });
      }
    }

    if (returnJump) {
      // Keep return-jump danmaku inside the playable timeline (at least 1s before known video end,
      // clamped to startMs) so end-of-video outros remain visible and never spill into a non-existent
      // next 6-minute window (e.g. exact 360s video or segment.end > videoDuration).
      const returnProgressMs =
        durationMs !== undefined && endMs > durationMs - RETURN_END_MARGIN_MS
          ? Math.max(startMs, durationMs - RETURN_END_MARGIN_MS)
          : endMs;
      if (returnProgressMs >= windowStartMs && returnProgressMs < windowEndMs) {
        const returnId =
          RETURN_DANMAKU_ID_BASE +
          BigInt(returnProgressMs) * 1000n +
          BigInt(segIdx);
        planned.push({
          kind: 'return',
          id: returnId,
          progressMs: returnProgressMs,
          targetMs: startMs,
          category: seg.category,
          targetSec: effectiveStart,
        });
      }
    }
  }

  if (planned.length === 0) {
    return { payload, changed: false };
  }

  const replyFields = decodeFields(payload);
  const existingIds = collectExistingDanmakuIds(replyFields);
  let oidBigInt = 0n;
  try {
    oidBigInt = cid ? BigInt(cid) : 0n;
  } catch {
    oidBigInt = 0n;
  }

  const appended: ProtoField[] = [];
  for (const item of planned) {
    const idStr = item.id.toString();
    // Keep injection idempotent if the deterministic danmaku id already exists in the payload.
    if (existingIds.has(idStr)) {
      continue;
    }
    existingIds.add(idStr);

    const meta = getCategoryMeta(item.category);
    const content =
      item.kind === 'forward'
        ? `【🪂空降 ▸ ${meta.emoji}${meta.label}】点此跳至 ${formatTimestamp(item.targetSec)} ⏩`
        : `【↩回看 ▸ ${meta.emoji}${meta.label}起点】点此回到 ${formatTimestamp(item.targetSec)}`;

    appended.push(
      makeMessageField(1, [
        makeVarintField(1, item.id),
        makeVarintField(2, item.progressMs),
        makeVarintField(3, 1), // mode = 1 (normal scrolling danmaku, matching live Bilibili airborne)
        makeVarintField(4, AIRBORNE_DANMAKU_FONTSIZE),
        makeVarintField(5, meta.color),
        makeStringField(6, 'bsb00000'),
        makeStringField(7, content),
        makeVarintField(8, nowSec),
        makeVarintField(9, 10),
        makeStringField(10, `airborne:${item.targetMs}`),
        makeVarintField(11, 0),
        makeStringField(12, idStr),
        makeVarintField(13, AIRBORNE_DANMAKU_ATTR),
        makeVarintField(25, 1),
        makeVarintField(26, oidBigInt),
        makeVarintField(27, 1),
      ])
    );
  }

  if (appended.length === 0) {
    return { payload, changed: false };
  }

  return {
    payload: encodeFields([...replyFields, ...appended]),
    changed: true,
  };
}
