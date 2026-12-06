import {
  encodeFields,
  makeBytesField,
  makeMessageField,
  makeStringField,
  makeVarintField,
} from '../proto/wire.js';

/**
 * Exact 19-byte protobuf payload for bilibili.app.interface.v1.ModeStatusReply:
 * 0a 11 08 02 12 09 74 65 65 6e 61 67 65 72 73 20 00 2a 00
 */
export function buildTeenagerModeStatusPayload(): Uint8Array {
  const userModel = makeMessageField(1, [
    makeVarintField(1, 2),
    makeStringField(2, 'teenagers'),
    makeVarintField(4, 0),
    makeBytesField(5, new Uint8Array(0)),
  ]);
  return encodeFields([userModel]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeModeStatusEntry(entry: Record<string, unknown>): boolean {
  const mode = entry.mode;
  const id = entry.id;
  if (mode !== 'teenagers' && id !== 2 && !('teenagers_status' in entry)) {
    return false;
  }
  entry.status = 0;
  entry.is_forced = 0;
  entry.must_teen = 0;
  entry.policy = { interval: 0, use_local_time: false };
  delete entry.popup;
  delete entry.show_popup;
  delete entry.dialog;
  delete entry.toast;
  delete entry.alert;
  return true;
}

export function handleTeenagerJson(url: string, json: Record<string, unknown>): boolean {
  const data = json.data;
  if (url.includes('/x/v2/account/mode/status')) {
    let changed = false;
    if (Array.isArray(data)) {
      for (const item of data) {
        if (isRecord(item) && sanitizeModeStatusEntry(item)) {
          changed = true;
        }
      }
      return changed;
    }
    if (isRecord(data)) {
      if (Array.isArray(data.user_models)) {
        for (const item of data.user_models) {
          if (isRecord(item) && sanitizeModeStatusEntry(item)) {
            changed = true;
          }
        }
      } else if (sanitizeModeStatusEntry(data)) {
        changed = true;
      }
    }
    return changed;
  }

  if (url.includes('/x/v2/account/teenagers/status')) {
    if (!isRecord(data)) return false;
    data.teenagers_status = 0;
    data.is_forced = 0;
    data.must_teen = 0;
    data.show_popup = false;
    data.popup = null;
    return true;
  }

  return false;
}
