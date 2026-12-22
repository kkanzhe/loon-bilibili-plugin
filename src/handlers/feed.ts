import {
  decodeFields,
  encodeFields,
  filterFields,
  getLastVarint,
  getMergedMessageFields,
  hasField,
  hasNonEmptyMessageField,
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
    const cover = getMergedMessageFields(cardFields, 1);
    if (cover.found && cover.fields.length > 0) {
      const base = getMergedMessageFields(cover.fields, 1);
      if (base.found && hasNonEmptyMessageField(base.fields, 12)) {
        return true;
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
    return getLastVarint(itemFields, 1) === DYNAMIC_TYPE_AD;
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

const PGC_PROMO_MODULE_TYPES = new Set<string>(['TIP', 'TIP_V2']);
const PGC_PROMO_BANNER_URL_PATTERN = /^https?:\/\/www\.bilibili\.com\/blackboard\/era\//i;

/**
 * Cleans promotional VIP/paid tip banners (`TIP` / `TIP_V2`, including iPad OGV pages)
 * and commercial era event banners inside `/pgc/page/channel`, `/ogv/page/v2/bangumi`,
 * and `/ogv/page/v2/cinema` JSON responses.
 */
export function handlePgcChannelJson(json: Record<string, unknown>): boolean {
  if (!isRecord(json.data) || !Array.isArray(json.data.modules)) {
    return false;
  }

  let changed = false;
  const keptModules: unknown[] = [];

  for (const mod of json.data.modules) {
    if (isRecord(mod)) {
      const modType = typeof mod.type === 'string' ? mod.type : '';
      if (PGC_PROMO_MODULE_TYPES.has(modType)) {
        changed = true;
        continue;
      }
      if (modType === 'BANNER' && isRecord(mod.module_data) && Array.isArray(mod.module_data.items)) {
        const beforeItems = mod.module_data.items.length;
        const filteredItems = mod.module_data.items.filter((item) => {
          if (!isRecord(item) || typeof item.url !== 'string') return true;
          return !PGC_PROMO_BANNER_URL_PATTERN.test(item.url.trim());
        });
        if (filteredItems.length !== beforeItems) {
          mod.module_data.items = filteredItems;
          changed = true;
          // Drop the now-empty BANNER container so the UI does not render a blank placeholder.
          if (filteredItems.length === 0) {
            continue;
          }
        }
      }
    }
    keptModules.push(mod);
  }

  if (changed) {
    json.data.modules = keptModules;
  }
  return changed;
}

/**
 * Suppresses PGC promotional activity popup overlays on `/pgc/activity/deliver/material/receive`.
 */
export function handlePgcActivityMaterialJson(json: Record<string, unknown>): boolean {
  if (!isRecord(json.data)) {
    return false;
  }
  const data = json.data;
  const alreadyClean =
    data.closeType === 'close_win' &&
    Array.isArray(data.container) &&
    data.container.length === 0 &&
    data.showTime === '';
  if (alreadyClean) {
    return false;
  }
  data.closeType = 'close_win';
  data.container = [];
  data.showTime = '';
  return true;
}

/**
 * Clears dedicated ad/activity material endpoints (`/x/vip/ads/materials`, `/x/resource/top/activity`).
 */
export function handleCommercialMaterialEmptyJson(json: Record<string, unknown>): boolean {
  if (json.code === -404 && json.data === null) {
    return false;
  }
  json.code = -404;
  json.message = '-404';
  json.data = null;
  return true;
}
