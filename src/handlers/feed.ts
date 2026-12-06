import {
  decodeFields,
  encodeFields,
  filterFields,
  getFirstBytes,
  getFirstVarint,
  hasField,
  mapNestedMessageFields,
  WIRE_TYPE_BYTES,
} from '../proto/wire.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FEED_COMMERCIAL_CARD_GOTO = /^(?:ad_|cm_|banner|game|live|special_s|vip_renew|new_tunnel)/;
const FEED_COMMERCIAL_GOTO = /^(?:ad_|cm_|banner|special_s|vip)/;
const FEED_COMMERCIAL_CARD_TYPE = /^(?:cm_|banner_)/;

const STORY_AD_CARD_GOTO = new Set<string>([
  'vertical_ad_av',
  'vertical_ad_live',
  'vertical_ad_picture',
]);

const STORY_OVERLAY_FIELDS = ['story_cart_icon', 'free_flow_toast', 'game_info', 'course_info'] as const;

const DYNAMIC_TYPE_AD = 15n;

function isFeedIndexAdItem(item: unknown): boolean {
  if (!isRecord(item)) return false;
  if (item.ad_info) return true;
  if (item.banner_item) return true;
  if (item.cm_stock) return true;
  if (item.ad_cb) return true;
  if (typeof item.card_goto === 'string' && FEED_COMMERCIAL_CARD_GOTO.test(item.card_goto)) {
    return true;
  }
  if (typeof item.goto === 'string' && FEED_COMMERCIAL_GOTO.test(item.goto)) {
    return true;
  }
  if (typeof item.card_type === 'string' && FEED_COMMERCIAL_CARD_TYPE.test(item.card_type)) {
    return true;
  }
  return false;
}

export function handleFeedIndexJson(json: Record<string, unknown>): boolean {
  if (!isRecord(json.data) || !Array.isArray(json.data.items)) {
    return false;
  }
  const before = json.data.items.length;
  const filtered = json.data.items.filter((item) => !isFeedIndexAdItem(item));
  json.data.items = filtered;
  return filtered.length !== before;
}

function isStoryAdItem(item: unknown): boolean {
  if (!isRecord(item)) return false;
  if (item.ad_info) return true;
  if (item.cm_stock) return true;
  if (item.ad_cb) return true;
  if (typeof item.card_goto === 'string' && STORY_AD_CARD_GOTO.has(item.card_goto)) {
    return true;
  }
  return false;
}

export function handleFeedStoryJson(json: Record<string, unknown>): boolean {
  if (!isRecord(json.data) || !Array.isArray(json.data.items)) {
    return false;
  }
  let changed = false;
  const filtered: unknown[] = [];
  for (const item of json.data.items) {
    if (isStoryAdItem(item)) {
      changed = true;
      continue;
    }
    if (isRecord(item)) {
      for (const overlayKey of STORY_OVERLAY_FIELDS) {
        if (overlayKey in item) {
          delete item[overlayKey];
          changed = true;
        }
      }
    }
    filtered.push(item);
  }
  if (changed) {
    json.data.items = filtered;
  }
  return changed;
}

function isPopularAdCard(cardBytes: Uint8Array): boolean {
  try {
    const cardFields = decodeFields(cardBytes);
    // field 11: small_cover_v5_ad
    if (hasField(cardFields, 11)) {
      return true;
    }
    // field 1: small_cover_v5 -> field 1: base -> field 12: ad_info (non-empty)
    const smallCoverV5 = getFirstBytes(cardFields, 1);
    if (smallCoverV5 && smallCoverV5.length > 0) {
      const coverFields = decodeFields(smallCoverV5);
      const baseBytes = getFirstBytes(coverFields, 1);
      if (baseBytes && baseBytes.length > 0) {
        const baseFields = decodeFields(baseBytes);
        const adInfo = getFirstBytes(baseFields, 12);
        if (adInfo && adInfo.length > 0) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function handlePopularGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  const fields = decodeFields(payload);
  const res = filterFields(fields, 1, (field) => {
    if (field.wireType !== WIRE_TYPE_BYTES || !field.bytes) return true;
    return !isPopularAdCard(field.bytes);
  });
  if (res.removed === 0) {
    return { payload, changed: false };
  }
  return { payload: encodeFields(res.fields), changed: true };
}

function isDynamicAdItem(itemBytes: Uint8Array): boolean {
  try {
    const itemFields = decodeFields(itemBytes);
    return getFirstVarint(itemFields, 1) === DYNAMIC_TYPE_AD;
  } catch {
    return false;
  }
}

export function handleDynamicGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  const fields = decodeFields(payload);
  const res = mapNestedMessageFields(fields, 1, (dynListFields) => {
    const filtered = filterFields(dynListFields, 1, (itemField) => {
      if (itemField.wireType !== WIRE_TYPE_BYTES || !itemField.bytes) return true;
      return !isDynamicAdItem(itemField.bytes);
    });
    return { fields: filtered.fields, changed: filtered.removed > 0 };
  });
  if (!res.changed) {
    return { payload, changed: false };
  }
  return { payload: encodeFields(res.fields), changed: true };
}
