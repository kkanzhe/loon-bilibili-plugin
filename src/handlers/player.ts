import {
  decodeFields,
  encodeFields,
  filterFields,
  getLastBytes,
  getLastString,
  getLastVarint,
  getMergedMessageFields,
  hasNonEmptyMessageField,
  mapNestedMessageFields,
  removeFields,
  WIRE_TYPE_BYTES,
  type ProtoField,
} from '../proto/wire.js';

// ViewUnite ModuleType values to drop:
// 18: ACTIVITY, 29: PAY_BAR, 37: SPECIALTAG, 55: MERCHANDISE, 63: VIDEO_MENTIONS
const VIEWUNITE_DROP_MODULE_TYPES = new Set<bigint>([18n, 29n, 37n, 55n, 63n]);
const VIEWUNITE_MODULE_RELATED_RECOMMEND = 28n;

// ViewUnite RelateCardType values to drop:
// 4: GAME, 5: CM_TYPE, 6: LIVE, 11: COURSE
const VIEWUNITE_DROP_RELATE_CARD_TYPES = new Set<bigint>([4n, 5n, 6n, 11n]);

// Legacy view.v1.ViewReply fields to remove:
// 23: label, 30: cms, 31: cm_config, 41: cm_ipad, 50: special_cell_new
const LEGACY_VIEW_DROP_FIELDS = new Set<number>([23, 30, 31, 41, 50]);

export function buildEmptyPlayerOverlayPayload(): Uint8Array {
  return new Uint8Array(0);
}

export function shouldDropRelateCard(cardFields: readonly ProtoField[]): boolean {
  const cardType = getLastVarint(cardFields, 1);
  if (cardType !== undefined && VIEWUNITE_DROP_RELATE_CARD_TYPES.has(cardType)) {
    return true;
  }
  // field 11: cm_stock (google.protobuf.Any embedded message; any non-empty wire instance means non-empty after MergeFrom)
  if (hasNonEmptyMessageField(cardFields, 11)) {
    return true;
  }
  // field 12: basic_info -> field 6: unique_id (non-empty)
  try {
    const basicInfo = getMergedMessageFields(cardFields, 12);
    if (basicInfo.found) {
      const uniqueId = getLastBytes(basicInfo.fields, 6);
      if (uniqueId && uniqueId.length > 0) {
        return true;
      }
    }
  } catch {
    // Ignore malformed basic_info
  }
  return false;
}

function shouldDropRelateCardBytes(bytes: Uint8Array): boolean {
  try {
    return shouldDropRelateCard(decodeFields(bytes));
  } catch {
    return false;
  }
}

function transformViewUniteModule(
  moduleFields: ProtoField[]
): { fields: ProtoField[]; changed: boolean } | null {
  const moduleType = getLastVarint(moduleFields, 1);
  if (moduleType !== undefined && VIEWUNITE_DROP_MODULE_TYPES.has(moduleType)) {
    return null;
  }
  if (moduleType === VIEWUNITE_MODULE_RELATED_RECOMMEND) {
    // field 22: relates -> field 1: cards (repeated RelateCard)
    const relatesRes = mapNestedMessageFields(moduleFields, 22, (relatesFields) => {
      const filtered = filterFields(relatesFields, 1, (cardField) => {
        if (cardField.wireType !== WIRE_TYPE_BYTES || !cardField.bytes) return true;
        return !shouldDropRelateCardBytes(cardField.bytes);
      });
      return { fields: filtered.fields, changed: filtered.removed > 0 };
    });
    return relatesRes;
  }
  return { fields: moduleFields, changed: false };
}

export function handleViewUniteViewGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  let fields = decodeFields(payload);
  let changed = false;

  // Remove field 7 (cm)
  const cmRemoved = removeFields(fields, [7]);
  if (cmRemoved.removed > 0) {
    fields = cmRemoved.fields;
    changed = true;
  }

  // In field 3 (req_user), remove subfield 7 (elec_plus_btn)
  const reqUserRes = mapNestedMessageFields(fields, 3, (reqUserFields) => {
    const res = removeFields(reqUserFields, [7]);
    return { fields: res.fields, changed: res.removed > 0 };
  });
  if (reqUserRes.changed) {
    fields = reqUserRes.fields;
    changed = true;
  }

  // In field 5 (tab) -> field 1 (tab_module) -> field 2 (introduction) -> field 2 (modules)
  const tabRes = mapNestedMessageFields(fields, 5, (tabFields) => {
    return mapNestedMessageFields(tabFields, 1, (tabModuleFields) => {
      return mapNestedMessageFields(tabModuleFields, 2, (introFields) => {
        return mapNestedMessageFields(introFields, 2, transformViewUniteModule);
      });
    });
  });
  if (tabRes.changed) {
    fields = tabRes.fields;
    changed = true;
  }

  return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
}

export function handleViewUniteAIRelateAsyncGrpc(
  payload: Uint8Array
): { payload: Uint8Array; changed: boolean } {
  let fields = decodeFields(payload);
  let changed = false;

  // Remove field 1 (cm) on AIRelateAsyncReply
  const cmRemoved = removeFields(fields, [1]);
  if (cmRemoved.removed > 0) {
    fields = cmRemoved.fields;
    changed = true;
  }

  // Filter RelateCards or Modules in field 2 (relates/modules)
  const listRes = mapNestedMessageFields(fields, 2, (itemFields) => {
    const typeVal = getLastVarint(itemFields, 1);
    if (
      typeVal !== undefined &&
      (VIEWUNITE_DROP_MODULE_TYPES.has(typeVal) || typeVal === VIEWUNITE_MODULE_RELATED_RECOMMEND)
    ) {
      return transformViewUniteModule(itemFields);
    }
    if (shouldDropRelateCard(itemFields)) {
      return null;
    }
    return { fields: itemFields, changed: false };
  });
  if (listRes.changed) {
    fields = listRes.fields;
    changed = true;
  }

  return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
}

export function handleViewUniteRelatesFeedGrpc(
  payload: Uint8Array
): { payload: Uint8Array; changed: boolean } {
  const fields = decodeFields(payload);
  // field 1: relates (repeated RelateCard)
  const filtered = filterFields(fields, 1, (cardField) => {
    if (cardField.wireType !== WIRE_TYPE_BYTES || !cardField.bytes) return true;
    return !shouldDropRelateCardBytes(cardField.bytes);
  });
  if (filtered.removed === 0) {
    return { payload, changed: false };
  }
  return { payload: encodeFields(filtered.fields), changed: true };
}

function isLegacyAdRelate(relateBytes: Uint8Array): boolean {
  try {
    const relateFields = decodeFields(relateBytes);
    // field 28: cm (non-empty)
    return hasNonEmptyMessageField(relateFields, 28);
  } catch {
    return false;
  }
}

export function handleLegacyViewGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  let fields = decodeFields(payload);
  let changed = false;

  const removed = removeFields(fields, LEGACY_VIEW_DROP_FIELDS);
  if (removed.removed > 0) {
    fields = removed.fields;
    changed = true;
  }

  // field 10: relates (repeated Relate)
  const relatesFiltered = filterFields(fields, 10, (relateField) => {
    if (relateField.wireType !== WIRE_TYPE_BYTES || !relateField.bytes) return true;
    return !isLegacyAdRelate(relateField.bytes);
  });
  if (relatesFiltered.removed > 0) {
    fields = relatesFiltered.fields;
    changed = true;
  }

  return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
}

export function handleLegacyRelatesFeedGrpc(
  payload: Uint8Array
): { payload: Uint8Array; changed: boolean } {
  const fields = decodeFields(payload);
  // field 1: list / relates (repeated Relate)
  const relatesFiltered = filterFields(fields, 1, (relateField) => {
    if (relateField.wireType !== WIRE_TYPE_BYTES || !relateField.bytes) return true;
    return !isLegacyAdRelate(relateField.bytes);
  });
  if (relatesFiltered.removed === 0) {
    return { payload, changed: false };
  }
  return { payload: encodeFields(relatesFiltered.fields), changed: true };
}

export function handlePlayViewUniteGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  const fields = decodeFields(payload);
  // field 9: view_info -> remove subfield 2 (prompt_bar)
  const res = mapNestedMessageFields(fields, 9, (viewInfoFields) => {
    const removed = removeFields(viewInfoFields, [2]);
    return { fields: removed.fields, changed: removed.removed > 0 };
  });
  return res.changed ? { payload: encodeFields(res.fields), changed: true } : { payload, changed: false };
}

const COMMERCIAL_COMMAND_DM_TAGS = new Set<string>([
  '#MALL#',
  '#GOODS#',
  '#SHOP#',
  '#AD#',
  '#CM#',
  '#PROMO#',
]);

const COMMERCIAL_URL_HOST_SUFFIXES = [
  'jd.com',
  '3.cn',
  'tb.cn',
  'taobao.com',
  'tmall.com',
  'pinduoduo.com',
  'yangkeduo.com',
  'vip.com',
  'suning.com',
  'ad.bilibili.com',
  'cm.bilibili.com',
  'mall.bilibili.com',
  'show.bilibili.com',
] as const;

const COMMERCIAL_APP_SCHEME_PATTERN =
  /(?:^|[\s"'<>()[\]{}])(?:(?:tbopen|openapp\.jdmobile|pinduoduo|vipshop|suning|tmall|taobao):\/\/|bilibili:\/\/(?:mall|cm|ad|goods|vip\/buy)(?:[/?#]|$))/i;

const HTTP_URL_EXTRACT_REGEX = /https?:\/\/[^\s"'<>()[\]{}]+/gi;

const COMMERCIAL_BARE_TEXT_PATTERN =
  /(?:(?:^|[^a-z0-9.-])(?:mall\.bilibili\.com|cm\.bilibili\.com|ad\.bilibili\.com|show\.bilibili\.com|taobao\.com|tmall\.com|jd\.com|3\.cn|tb\.cn|pinduoduo\.com|yangkeduo\.com|vip\.com|suning\.com)(?:$|[^a-z0-9.-])|(?:^|[^a-z0-9.-])b23\.tv\/cm(?:[/?#-]|$)|"is_ad"\s*:\s*true|"ad_extra"|"goods_id"|"ad_id"|"creative_id"|"app_package_name")/i;

const STRUCTURED_COMMERCIAL_EXTRA_KEYS = [
  'ad_id',
  'creative_id',
  'goods_id',
  'ad_extra',
  'app_package_name',
] as const;

const EXTRA_URL_KEYS = ['url', 'link', 'jump_url', 'target_url'] as const;

function hostMatchesSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/**
 * Pure-JS HTTP(S) URL commercial host parser (no `globalThis.URL` dependency).
 * Extracts real hostname after stripping optional `userinfo@`, `:port`, and trailing `.`,
 * and matches strictly on DNS label boundaries. Never scans pathname/query/hash of non-commercial hosts.
 */
function isCommercialHttpUrl(rawUrl: string): boolean {
  const match = /^https?:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(rawUrl);
  if (!match) return false;
  let authority = match[1]!.toLowerCase();
  const atIdx = authority.lastIndexOf('@');
  if (atIdx !== -1) {
    authority = authority.slice(atIdx + 1);
  }
  const colonIdx = authority.indexOf(':');
  const host = (colonIdx !== -1 ? authority.slice(0, colonIdx) : authority).replace(/\.+$/, '');
  if (!host) return false;
  const pathname = (match[2] ?? '').toLowerCase();

  for (const suffix of COMMERCIAL_URL_HOST_SUFFIXES) {
    if (hostMatchesSuffix(host, suffix)) {
      return true;
    }
  }
  if (host === 'b23.tv' && /^\/cm(?:[/?#-]|$)/i.test(pathname)) {
    return true;
  }
  return false;
}

function containsCommercialUrl(text: string): boolean {
  if (!text) return false;
  if (COMMERCIAL_APP_SCHEME_PATTERN.test(text)) {
    return true;
  }
  HTTP_URL_EXTRACT_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTTP_URL_EXTRACT_REGEX.exec(text)) !== null) {
    if (isCommercialHttpUrl(m[0])) {
      return true;
    }
  }
  return false;
}

function stripHttpUrls(text: string): string {
  if (!text) return '';
  return text.replace(HTTP_URL_EXTRACT_REGEX, ' ');
}

function hasNonEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined || val === false || val === 0) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val as Record<string, unknown>).length > 0;
  return true;
}

function collectExtraStringValues(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.trim().length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectExtraStringValues(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectExtraStringValues(v, out, depth + 1);
    }
  }
}

function isCommercialCommandDm(bytes: Uint8Array): boolean {
  try {
    const fields = decodeFields(bytes);
    const command = (getLastString(fields, 4) ?? '').trim().toUpperCase();
    // Always preserve legitimate interactive danmaku (#VOTE#, #ATTENTION#, #UP#, #GRADE#, etc.)
    if (
      command === '#VOTE#' ||
      command === '#ATTENTION#' ||
      command === '#UP#' ||
      command === '#GRADE#'
    ) {
      return false;
    }
    if (command && COMMERCIAL_COMMAND_DM_TAGS.has(command)) {
      return true;
    }
    const content = getLastString(fields, 5) ?? '';
    const extra = getLastString(fields, 9) ?? '';

    // Always drop if content contains an actual commercial HTTP(S) URL or commercial app scheme.
    if (containsCommercialUrl(content)) {
      return true;
    }

    const trimmedExtra = extra.trim();
    if (trimmedExtra.startsWith('{') && trimmedExtra.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmedExtra);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (obj.is_ad === true) {
            return true;
          }
          for (const key of STRUCTURED_COMMERCIAL_EXTRA_KEYS) {
            if (hasNonEmptyValue(obj[key])) {
              return true;
            }
          }
          // Check decoded URL fields with the unified pure-JS hostname & app-scheme parser
          // (handles JSON \/ and \u002f escapes without unanchored substring false positives).
          for (const urlKey of EXTRA_URL_KEYS) {
            const urlVal = obj[urlKey];
            if (typeof urlVal === 'string' && containsCommercialUrl(urlVal)) {
              return true;
            }
          }
          // Also check any other decoded string values in extra for commercial URLs/schemes.
          const extraStrings: string[] = [];
          collectExtraStringValues(obj, extraStrings);
          for (const s of extraStrings) {
            if (containsCommercialUrl(s)) {
              return true;
            }
          }
          // When extra JSON explicitly declares is_ad === false with no commercial URLs or
          // structured commercial fields, preserve prose mentions of bare domains and doc URLs.
          if (obj.is_ad === false) {
            return false;
          }
          // When is_ad is not explicitly false, strip already-verified non-commercial HTTP(S)
          // URLs before fallback bare-domain text matching so path/query segments never false-match.
          if (COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(content))) {
            return true;
          }
          for (const s of extraStrings) {
            if (COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(s))) {
              return true;
            }
          }
          return false;
        }
      } catch {
        // Fall through to non-JSON extra handling
      }
    }

    if (containsCommercialUrl(extra)) {
      return true;
    }
    return (
      COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(extra)) ||
      COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(content))
    );
  } catch {
    return false;
  }
}

export function handleDmViewGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  let fields = decodeFields(payload);
  let changed = false;

  // Remove field 18 (activity_meta) and field 25 (qoe)
  const removed = removeFields(fields, [18, 25]);
  if (removed.removed > 0) {
    fields = removed.fields;
    changed = true;
  }

  // Inside field 22 (command), only filter clearly commercial subfield 1 (command_dms);
  // preserve legitimate #VOTE#, #ATTENTION#, #UP#, #GRADE# and unknown entries.
  const cmdRes = mapNestedMessageFields(fields, 22, (cmdFields) => {
    const filtered = filterFields(cmdFields, 1, (f) => {
      if (f.wireType !== WIRE_TYPE_BYTES || !f.bytes) return true;
      return !isCommercialCommandDm(f.bytes);
    });
    return { fields: filtered.fields, changed: filtered.removed > 0 };
  });
  if (cmdRes.changed) {
    fields = cmdRes.fields;
    changed = true;
  }

  return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
}
