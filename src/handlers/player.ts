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
  WIRE_TYPE_VARINT,
  type ProtoField,
} from '../proto/wire.js';

// ViewUnite ModuleType values:
// 3: UGC_HEADLINE (strip promotional label in field 5 -> field 1)
// 18: ACTIVITY, 29: PAY_BAR, 37: SPECIALTAG, 55: MERCHANDISE, 63: VIDEO_MENTIONS
const VIEWUNITE_MODULE_UGC_HEADLINE = 3n;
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
  if (moduleType === VIEWUNITE_MODULE_UGC_HEADLINE) {
    // field 5: head_line -> remove subfield 1 (promotional label)
    return mapNestedMessageFields(moduleFields, 5, (headlineFields) => {
      const removed = removeFields(headlineFields, [1]);
      return { fields: removed.fields, changed: removed.removed > 0 };
    });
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

// Expected `RelateCard` payload field numbers for RelateCardType values that collide with
// ViewUnite ModuleType (4=GAME vs UGC_INTRODUCTION, 5=CM_TYPE vs KING_POSITION, 6=LIVE, 11=COURSE).
const RELATE_CARD_ALLOWED_EXTRA_FIELDS: Readonly<Record<number, ReadonlySet<number>>> = {
  4: new Set([5, 11, 12]), // GAME -> field 5 (game), 11 (cm_stock), 12 (basic_info)
  5: new Set([6, 11, 12]), // CM_TYPE -> field 6 (cm), 11 (cm_stock), 12 (basic_info)
  6: new Set([7, 11, 12]), // LIVE -> field 7 (live), 11 (cm_stock), 12 (basic_info)
  11: new Set([14, 11, 12]), // COURSE -> field 14 (course), 11 (cm_stock), 12 (basic_info)
};

function isLikelyFlatViewUniteModule(
  itemFields: readonly ProtoField[],
  typeVal: bigint | undefined
): boolean {
  if (typeVal === undefined) return false;
  if (
    VIEWUNITE_DROP_MODULE_TYPES.has(typeVal) ||
    typeVal === VIEWUNITE_MODULE_RELATED_RECOMMEND ||
    typeVal === VIEWUNITE_MODULE_UGC_HEADLINE
  ) {
    return true;
  }
  // Module.id is field 2 (varint), whereas RelateCard field 2 is RelateAVCard (bytes);
  // RelateCard only defines fields 1..14, while Module uses fields >= 15 (e.g. 22 relates).
  if (
    itemFields.some(
      (f) => (f.fieldNumber === 2 && f.wireType === WIRE_TYPE_VARINT) || f.fieldNumber >= 15
    )
  ) {
    return true;
  }
  // For colliding enum values (4/5/6/11), if any non-type field falls outside that
  // RelateCardType's own schema (e.g. UGC_INTRODUCTION(4) field 6, KING_POSITION(5) field 7,
  // or Module.title field 3), treat it as a normal ViewUnite Module and preserve it.
  const allowedFields = RELATE_CARD_ALLOWED_EXTRA_FIELDS[Number(typeVal)];
  if (allowedFields) {
    const hasNonRelateCardField = itemFields.some(
      (f) => f.fieldNumber !== 1 && !allowedFields.has(f.fieldNumber)
    );
    if (hasNonRelateCardField) {
      return true;
    }
  }
  return false;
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

  // Filter field 2: real wire schema is `AsyncModule { repeated Module modules = 1; }`;
  // also retain backward-compatible handling when field 2 directly holds a Module or RelateCard
  // while preventing ModuleType/RelateCardType enum collisions (4/5/6/11).
  const listRes = mapNestedMessageFields(fields, 2, (itemFields) => {
    const hasNestedAsyncModules = itemFields.some(
      (f) => f.fieldNumber === 1 && f.wireType === WIRE_TYPE_BYTES && f.bytes !== undefined
    );
    if (hasNestedAsyncModules) {
      return mapNestedMessageFields(itemFields, 1, transformViewUniteModule);
    }

    const typeVal = getLastVarint(itemFields, 1);
    if (isLikelyFlatViewUniteModule(itemFields, typeVal)) {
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

const COMMERCIAL_APP_SCHEME_ANCHORED_PATTERN =
  /^(?:(?:tbopen|openapp\.jdmobile|pinduoduo|vipshop|suning|tmall|taobao):\/\/|bilibili:\/\/(?:mall|cm|ad|goods|vip\/buy)(?:[/?#]|$))/i;

const SINGLE_URI_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

const URI_SCHEME_REGEX =
  /(https?|tbopen|openapp\.jdmobile|pinduoduo|vipshop|suning|tmall|taobao|bilibili):\/\//gi;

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

interface UriSpan {
  start: number;
  end: number;
  token: string;
  isHttp: boolean;
}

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

function isCommercialAppSchemeUri(uri: string): boolean {
  return COMMERCIAL_APP_SCHEME_ANCHORED_PATTERN.test(uri);
}

/**
 * Whole-value classification for structured single-URI fields (`url`, `link`, `jump_url`, `target_url`).
 * When the entire value is a single whitespace-free URI, classifies solely by its scheme/authority
 * without re-scanning embedded examples in pathname/query/hash.
 */
function classifySingleUriValue(rawValue: string): 'commercial' | 'safe' | 'not_single_uri' {
  const trimmed = rawValue.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return 'not_single_uri';
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return isCommercialHttpUrl(trimmed) ? 'commercial' : 'safe';
  }
  if (isCommercialAppSchemeUri(trimmed)) {
    return 'commercial';
  }
  if (SINGLE_URI_SCHEME_PATTERN.test(trimmed)) {
    return 'safe';
  }
  return 'not_single_uri';
}

function isUriStopChar(ch: number): boolean {
  if (ch <= 0x20 || ch === 0xa0 || ch === 0x3000) return true;
  if (ch === 34 || ch === 39 || ch === 60 || ch === 62) return true; // " ' < >
  // Full-width CJK punctuation & brackets
  return (
    ch === 0xff0c || // ，
    ch === 0x3002 || // 。
    ch === 0xff1b || // ；
    ch === 0xff1a || // ：
    ch === 0xff01 || // ！
    ch === 0xff1f || // ？
    ch === 0x300c || // 「
    ch === 0x300d || // 」
    ch === 0x300e || // 『
    ch === 0x300f || // 』
    ch === 0xff08 || // （
    ch === 0xff09 || // ）
    ch === 0x3010 || // 【
    ch === 0x3011    // 】
  );
}

function isAsciiAlphaNum(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) || // 0-9
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122)   // a-z
  );
}

function isAppSchemePrefixDisallowed(ch: number): boolean {
  return isAsciiAlphaNum(ch) || ch === 95 || ch === 46 || ch === 45; // _ . -
}

/**
 * Single-pass left-to-right balanced-delimiter URI lexer (pure JS, no `URL`/`URLSearchParams`).
 * Recognizes complete HTTP(S) and app-scheme URI tokens with balanced `()`, `[]`, `{}` so
 * parenthesized or query-embedded examples inside an outer doc URL (e.g. `?example=(tbopen://item)`
 * or `?url=https://jd.com/item`) stay part of the outer HTTP(S) token, while standalone
 * `URL=https://jd.com/item`, `点击https://jd.com/item`, or `(tbopen://item)` in prose are caught.
 */
function extractUriSpans(text: string): UriSpan[] {
  if (!text) return [];
  const spans: UriSpan[] = [];
  URI_SCHEME_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URI_SCHEME_REGEX.exec(text)) !== null) {
    const scheme = match[1]!;
    const schemePrefix = match[0];
    const start = match.index;
    const isHttp = /^https?$/i.test(scheme);
    if (start > 0) {
      const prevCh = text.charCodeAt(start - 1);
      if (isHttp ? isAsciiAlphaNum(prevCh) : isAppSchemePrefixDisallowed(prevCh)) {
        URI_SCHEME_REGEX.lastIndex = start + schemePrefix.length;
        continue;
      }
    }
    let i = start + schemePrefix.length;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;

    while (i < text.length) {
      const ch = text.charCodeAt(i);
      if (isUriStopChar(ch)) break;
      if (ch === 40) {
        parenDepth++;
      } else if (ch === 41) {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (ch === 91) {
        bracketDepth++;
      } else if (ch === 93) {
        if (bracketDepth === 0) break;
        bracketDepth--;
      } else if (ch === 123) {
        braceDepth++;
      } else if (ch === 125) {
        if (braceDepth === 0) break;
        braceDepth--;
      }
      i++;
    }

    let end = i;
    while (end > start + schemePrefix.length) {
      const ch = text.charCodeAt(end - 1);
      if (ch === 46 || ch === 44 || ch === 59 || ch === 58 || ch === 33 || ch === 63) {
        end--;
      } else {
        break;
      }
    }

    const token = text.slice(start, end);
    if (token.length > schemePrefix.length) {
      spans.push({
        start,
        end,
        token,
        isHttp,
      });
    }

    URI_SCHEME_REGEX.lastIndex = Math.max(end, start + schemePrefix.length);
  }
  return spans;
}

function containsCommercialUrl(text: string): boolean {
  if (!text) return false;
  const spans = extractUriSpans(text);
  for (const span of spans) {
    if (span.isHttp) {
      if (isCommercialHttpUrl(span.token)) {
        return true;
      }
    } else if (isCommercialAppSchemeUri(span.token)) {
      return true;
    }
  }
  return false;
}

function stripHttpUrls(text: string): string {
  if (!text) return '';
  const spans = extractUriSpans(text);
  if (spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    if (!span.isHttp) continue;
    out += text.slice(cursor, span.start) + ' ';
    cursor = span.end;
  }
  if (cursor === 0) return text;
  out += text.slice(cursor);
  return out;
}

function hasNonEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined || val === false || val === 0) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val as Record<string, unknown>).length > 0;
  return true;
}

function collectExtraStringValues(
  value: unknown,
  out: string[],
  depth = 0,
  skipTopLevelKeys?: ReadonlySet<string>
): void {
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
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (depth === 0 && skipTopLevelKeys?.has(k)) continue;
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
          // Classify structured single-URI fields as whole values first (no inner query/path re-scan).
          const classifiedSafeUrlKeys = new Set<string>();
          for (const urlKey of EXTRA_URL_KEYS) {
            const urlVal = obj[urlKey];
            if (typeof urlVal !== 'string') continue;
            const verdict = classifySingleUriValue(urlVal);
            if (verdict === 'commercial') {
              return true;
            }
            if (verdict === 'safe') {
              classifiedSafeUrlKeys.add(urlKey);
            } else if (containsCommercialUrl(urlVal)) {
              return true;
            }
          }
          // Check all remaining decoded string values in extra (skipping already-verified safe single-URI fields).
          const extraStrings: string[] = [];
          collectExtraStringValues(obj, extraStrings, 0, classifiedSafeUrlKeys);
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

const PGC_PAYMENT_PROMO_KEYS = [
  'vip_promotion',
  'vip_first_promotion',
  'vip_discount_promotion',
  'promotion',
  'coupon_promotion',
] as const;

/**
 * Strips ONLY purely promotional VIP marketing copy fields inside `data.payment`
 * on `/pgc/view/v2/app/season`, preserving legitimate purchase/ticket structures
 * (`price`, `pay_type` including `allow_ticket`, `pay_pack`, `dialog`, etc.).
 */
export function handlePgcSeasonJson(json: Record<string, unknown>): boolean {
  const data = json.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return false;
  }
  const payment = (data as Record<string, unknown>).payment;
  if (typeof payment !== 'object' || payment === null || Array.isArray(payment)) {
    return false;
  }
  const paymentRec = payment as Record<string, unknown>;
  let changed = false;
  for (const key of PGC_PAYMENT_PROMO_KEYS) {
    if (key in paymentRec && paymentRec[key] !== undefined) {
      delete paymentRec[key];
      changed = true;
    }
  }
  return changed;
}
