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
import type { SkipSegment } from './client.js';

export interface VideoPointData {
  type: number;
  from: number;
  to: number;
  content: string;
  cover: string;
  extraFields?: ProtoField[];
}

const CATEGORY_LABELS: Record<string, string> = {
  sponsor: '赞助片段',
  selfpromo: '自我推广',
  intro: '片头',
  outro: '片尾',
  interaction: '三连提醒',
  preview: '预告回顾',
  exclusive_access: '独家合作',
  filler: '无关内容',
  music_offtopic: '非音乐部分',
};

export function getCategoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? '跳过片段';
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

function resolveMaxVideoDuration(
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

export function mergeVideoPoints(
  existingPoints: readonly VideoPointData[],
  segments: readonly SkipSegment[],
  videoDuration?: number
): VideoPointData[] {
  const sbPoints: VideoPointData[] = segments
    .map((seg) => {
      const from = Math.max(0, Math.floor(seg.start));
      const to = Math.max(from + 1, Math.ceil(seg.end));
      return {
        type: 2,
        from,
        to,
        content: `空降助手 · ${getCategoryLabel(seg.category)}`,
        cover: '',
      };
    })
    .sort((a, b) => a.from - b.from || a.to - b.to);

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
    const resolvedDuration = resolveMaxVideoDuration(segments, videoDuration);
    const durationSec = resolvedDuration !== undefined ? Math.floor(resolvedDuration) : 0;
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

  // Splice SponsorBlock intervals into existing continuous UP chapters without overlapping.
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
): ProtoField[] {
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
  return setOrReplaceField(withNewPoints, permanentFieldNumber, makeVarintField(permanentFieldNumber, 1));
}

export function injectViewUniteViewProgress(
  payload: Uint8Array,
  segments: readonly SkipSegment[],
  videoDuration?: number
): { payload: Uint8Array; changed: boolean } {
  if (segments.length === 0) {
    return { payload, changed: false };
  }

  // ViewProgressReply: remove field 4 (dm), merge ALL wire instances of field 1 (video_guide)
  // and field 2 (video_point) so chapters, cards, and unknown fields across split instances survive.
  const rootWithoutDm = removeFields(decodeFields(payload), [4]).fields;

  const videoGuideFields = getMergedMessageFields(rootWithoutDm, 1).fields;
  const videoPointFields = getMergedMessageFields(videoGuideFields, 2).fields;

  // Inside video_point: field 1 = repeated VideoPoint points, field 3 = bool point_permanent
  const updatedVideoPoint = replaceVideoPointList(videoPointFields, 1, 3, segments, videoDuration);
  const updatedVideoGuide = setOrReplaceField(
    videoGuideFields,
    2,
    makeMessageField(2, updatedVideoPoint)
  );
  const updatedRoot = setOrReplaceField(
    rootWithoutDm,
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

  // Legacy view.v1.ViewProgressReply: remove field 1 (video_guide), update field 4 (points), field 6 (point_permanent)
  const rootWithoutGuide = removeFields(decodeFields(payload), [1]).fields;
  const updatedRoot = replaceVideoPointList(rootWithoutGuide, 4, 6, segments, videoDuration);
  return { payload: encodeFields(updatedRoot), changed: true };
}

const SEGMENT_WINDOW_MS = 360000; // 6 minutes per danmaku segment
const REMINDER_INTERVAL_MS = 6000;
const REMINDER_END_GUARD_MS = 3000;
const MAX_REMINDERS_PER_SEGMENT = 3;
const AIRBORNE_DANMAKU_ATTR = 1048576; // 1 << 20

export function injectDmSegMobile(
  payload: Uint8Array,
  segments: readonly SkipSegment[],
  segmentIndex: number,
  cid: string,
  nowSec = Math.floor(Date.now() / 1000)
): { payload: Uint8Array; changed: boolean } {
  if (segments.length === 0) {
    return { payload, changed: false };
  }

  const idx = segmentIndex >= 1 ? Math.floor(segmentIndex) : 1;
  const windowStartMs = (idx - 1) * SEGMENT_WINDOW_MS;
  const windowEndMs = idx * SEGMENT_WINDOW_MS;

  interface PlannedDanmaku {
    segIndex: number;
    reminderIndex: number;
    progressMs: number;
    endMs: number;
    category: string;
    endSec: number;
  }

  const planned: PlannedDanmaku[] = [];
  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx]!;
    const startMs = Math.max(0, Math.floor(seg.start * 1000));
    const endMs = Math.max(startMs + 1000, Math.floor(seg.end * 1000));

    for (let k = 0; k < MAX_REMINDERS_PER_SEGMENT; k += 1) {
      const progressMs = startMs + k * REMINDER_INTERVAL_MS;
      if (k > 0 && progressMs > endMs - REMINDER_END_GUARD_MS) {
        break;
      }
      if (progressMs >= windowStartMs && progressMs < windowEndMs) {
        planned.push({
          segIndex: segIdx,
          reminderIndex: k,
          progressMs,
          endMs,
          category: seg.category,
          endSec: seg.end,
        });
      }
    }
  }

  if (planned.length === 0) {
    return { payload, changed: false };
  }

  const replyFields = decodeFields(payload);
  let oidBigInt = 0n;
  try {
    oidBigInt = cid ? BigInt(cid) : 0n;
  } catch {
    oidBigInt = 0n;
  }

  const appended: ProtoField[] = planned.map((item) => {
    const id =
      900000000000000000n +
      BigInt(item.progressMs) * 1000n +
      BigInt(item.segIndex * 10 + item.reminderIndex);
    const label = getCategoryLabel(item.category);
    const content = `⚡ 空降助手: 点击跳过${label} -> ${formatTimestamp(item.endSec)}`;

    return makeMessageField(1, [
      makeVarintField(1, id),
      makeVarintField(2, item.progressMs),
      makeVarintField(3, 1), // mode = 1 (normal scrolling danmaku, matching live Bilibili airborne)
      makeVarintField(4, 25),
      makeVarintField(5, 16777215),
      makeStringField(6, 'bsb00000'),
      makeStringField(7, content),
      makeVarintField(8, nowSec),
      makeVarintField(9, 10),
      makeStringField(10, `airborne:${item.endMs}`),
      makeVarintField(11, 0),
      makeStringField(12, id.toString()),
      makeVarintField(13, AIRBORNE_DANMAKU_ATTR),
      makeVarintField(25, 1),
      makeVarintField(26, oidBigInt),
      makeVarintField(27, 1),
    ]);
  });

  return {
    payload: encodeFields([...replyFields, ...appended]),
    changed: true,
  };
}
