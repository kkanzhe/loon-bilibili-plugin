import {
  decodeFields,
  encodeFields,
  filterFields,
  getFirstBytes,
  getFirstVarint,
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
  const cardType = getFirstVarint(cardFields, 1);
  if (cardType !== undefined && VIEWUNITE_DROP_RELATE_CARD_TYPES.has(cardType)) {
    return true;
  }
  // field 11: cm_stock (non-empty)
  const cmStock = getFirstBytes(cardFields, 11);
  if (cmStock && cmStock.length > 0) {
    return true;
  }
  // field 12: basic_info -> field 6: unique_id (non-empty)
  const basicInfoBytes = getFirstBytes(cardFields, 12);
  if (basicInfoBytes && basicInfoBytes.length > 0) {
    try {
      const basicInfoFields = decodeFields(basicInfoBytes);
      const uniqueId = getFirstBytes(basicInfoFields, 6);
      if (uniqueId && uniqueId.length > 0) {
        return true;
      }
    } catch {
      // Ignore malformed basic_info
    }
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
  const moduleType = getFirstVarint(moduleFields, 1);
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
    const typeVal = getFirstVarint(itemFields, 1);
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
    const cm = getFirstBytes(relateFields, 28);
    return Boolean(cm && cm.length > 0);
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

export function handleDmViewGrpc(payload: Uint8Array): { payload: Uint8Array; changed: boolean } {
  let fields = decodeFields(payload);
  let changed = false;

  // Remove field 18 (activity_meta) and field 25 (qoe)
  const removed = removeFields(fields, [18, 25]);
  if (removed.removed > 0) {
    fields = removed.fields;
    changed = true;
  }

  // Inside field 22 (command), remove subfield 1 (command_dms)
  const cmdRes = mapNestedMessageFields(fields, 22, (cmdFields) => {
    const r = removeFields(cmdFields, [1]);
    return { fields: r.fields, changed: r.removed > 0 };
  });
  if (cmdRes.changed) {
    fields = cmdRes.fields;
    changed = true;
  }

  return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
}
