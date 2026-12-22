import {
  decodeFields,
  decodeUtf8,
  encodeFields,
  filterFields,
  getLastBytes,
  getLastString,
  getLastVarint,
  getMergedMessageFields,
  removeFields,
  WIRE_TYPE_BYTES,
} from '../proto/wire.js';

const COMMERCIAL_URL_PATTERN =
  /(?:(?:^|[^a-z0-9.-])b23\.tv\/(?:cm|mall)(?:$|[^a-z0-9_])|(?:^|[^a-z0-9-])(?:(?:cm|gaoneng|mall)\.bilibili\.com|uland\.taobao\.com|u\.jd\.com|pinduoduo\.com)(?:$|[^a-z0-9.-])|ad_cb=)/i;

// SubjectTopCard.Type: 3 = CM, 5 = OPERATION
const DROP_SUBJECT_TOP_CARD_TYPES = new Set<bigint>([3n, 5n]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasCommercialUrl(text: string | undefined): boolean {
  return typeof text === 'string' && COMMERCIAL_URL_PATTERN.test(text);
}

function isCommercialSubjectTopCardGrpc(cardBytes: Uint8Array): boolean {
  try {
    const cardFields = decodeFields(cardBytes);
    const typeVal = getLastVarint(cardFields, 1);
    return typeVal !== undefined && DROP_SUBJECT_TOP_CARD_TYPES.has(typeVal);
  } catch {
    return false;
  }
}

function isCommercialUrlMapEntryGrpc(entryBytes: Uint8Array): boolean {
  try {
    const entryFields = decodeFields(entryBytes);
    // map<string, Url>: field 1 = key (url string), field 2 = value (Url message)
    const key = getLastString(entryFields, 1);
    if (hasCommercialUrl(key)) {
      return true;
    }
    const urlMsg = getMergedMessageFields(entryFields, 2);
    if (urlMsg.found && urlMsg.fields.length > 0) {
      // Url field 6: app_package_name (non-empty indicates app-install ad)
      const appPkg = getLastBytes(urlMsg.fields, 6);
      if (appPkg && appPkg.length > 0) {
        return true;
      }
      // Also check any string fields inside Url for commercial jump URLs
      for (const f of urlMsg.fields) {
        if (f.wireType === WIRE_TYPE_BYTES && f.bytes && f.bytes.length > 0) {
          const decoded = decodeUtf8(f.bytes);
          if (hasCommercialUrl(decoded)) {
            return true;
          }
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isCommercialTopReplyGrpc(replyBytes: Uint8Array): boolean {
  try {
    const replyFields = decodeFields(replyBytes);
    // ReplyInfo field 12: content (merge all split wire instances)
    const content = getMergedMessageFields(replyFields, 12);
    if (!content.found || content.fields.length === 0) {
      return false;
    }
    // Content field 1: message (last-one-wins)
    const message = getLastString(content.fields, 1);
    if (hasCommercialUrl(message)) {
      return true;
    }
    // Content field 5: repeated map entry urls
    for (const f of content.fields) {
      if (f.fieldNumber === 5 && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
        if (isCommercialUrlMapEntryGrpc(f.bytes)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function handleReplyMainListGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  let fields = decodeFields(payload);
  let changed = false;

  // Remove field 11 (cm) and field 27 (mixed_cards)
  const removed = removeFields(fields, [11, 27]);
  if (removed.removed > 0) {
    fields = removed.fields;
    changed = true;
  }

  // Filter field 28 (subject_top_cards)
  const topCardsRes = filterFields(fields, 28, (cardField) => {
    if (cardField.wireType !== WIRE_TYPE_BYTES || !cardField.bytes) return true;
    return !isCommercialSubjectTopCardGrpc(cardField.bytes);
  });
  if (topCardsRes.removed > 0) {
    fields = topCardsRes.fields;
    changed = true;
  }

  // Filter field 14 (top_replies)
  const topRepliesRes = filterFields(fields, 14, (replyField) => {
    if (replyField.wireType !== WIRE_TYPE_BYTES || !replyField.bytes) return true;
    return !isCommercialTopReplyGrpc(replyField.bytes);
  });
  if (topRepliesRes.removed > 0) {
    fields = topRepliesRes.fields;
    changed = true;
  }

  return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
}

function isCommercialJsonReply(reply: unknown): boolean {
  if (!isRecord(reply)) return false;
  if (reply.ad_info) return true;
  const content = reply.content;
  if (!isRecord(content)) return false;

  if (typeof content.message === 'string' && hasCommercialUrl(content.message)) {
    return true;
  }

  if (isRecord(content.jump_url)) {
    for (const [key, val] of Object.entries(content.jump_url)) {
      if (hasCommercialUrl(key)) return true;
      if (isRecord(val)) {
        if (typeof val.app_package_name === 'string' && val.app_package_name.length > 0) {
          return true;
        }
        if (typeof val.pc_url === 'string' && hasCommercialUrl(val.pc_url)) return true;
        if (typeof val.url === 'string' && hasCommercialUrl(val.url)) return true;
        if (typeof val.title === 'string' && hasCommercialUrl(val.title)) return true;
      }
    }
  }

  return false;
}

function isCommercialJsonNotice(notice: unknown): boolean {
  if (!isRecord(notice)) return false;
  if (notice.ad_info || notice.cm) return true;
  if (typeof notice.link === 'string' && hasCommercialUrl(notice.link)) return true;
  if (typeof notice.title === 'string' && hasCommercialUrl(notice.title)) return true;
  if (typeof notice.content === 'string' && hasCommercialUrl(notice.content)) return true;
  return false;
}

function isCommercialJsonSubjectTopCard(card: unknown): boolean {
  if (!isRecord(card)) return false;
  if (card.type === 3 || card.type === 5 || card.type === 'cm' || card.type === 'operation') {
    return true;
  }
  if (card.cm || card.ad_info) return true;
  return false;
}

export function handleReplyJson(json: Record<string, unknown>): boolean {
  if (!isRecord(json.data)) {
    return false;
  }
  const data = json.data;
  let changed = false;

  if ('cm' in data) {
    delete data.cm;
    changed = true;
  }
  if ('cm_info' in data) {
    delete data.cm_info;
    changed = true;
  }

  if (Array.isArray(data.subject_top_cards)) {
    const before = data.subject_top_cards.length;
    const filteredCards = data.subject_top_cards.filter(
      (card) => !isCommercialJsonSubjectTopCard(card)
    );
    data.subject_top_cards = filteredCards;
    if (filteredCards.length !== before) {
      changed = true;
    }
  }

  if ('notice' in data && isCommercialJsonNotice(data.notice)) {
    delete data.notice;
    changed = true;
  }

  if (Array.isArray(data.top_replies)) {
    const before = data.top_replies.length;
    const filteredReplies = data.top_replies.filter((reply) => !isCommercialJsonReply(reply));
    data.top_replies = filteredReplies;
    if (filteredReplies.length !== before) {
      changed = true;
    }
  }

  if (isRecord(data.top) && isCommercialJsonReply(data.top.upper)) {
    data.top.upper = null;
    changed = true;
  }

  return changed;
}
