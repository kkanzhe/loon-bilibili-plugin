import { gunzipSync, gzipSync } from 'fflate';

export interface GrpcFrame {
  compressedFlag: 0 | 1;
  payload: Uint8Array;
  trailing: Uint8Array;
}

export function unwrapGrpcFrame(body: unknown, httpStatus?: number): GrpcFrame | null {
  if (typeof httpStatus === 'number' && httpStatus !== 200) {
    return null;
  }
  if (!(body instanceof Uint8Array) || body.length < 5) {
    return null;
  }

  const flag = body[0];
  if (flag !== 0 && flag !== 1) {
    return null;
  }

  const frameLen =
    (((body[1]! << 24) >>> 0) + (body[2]! << 16) + (body[3]! << 8) + body[4]!) >>> 0;
  if (5 + frameLen > body.length) {
    return null;
  }

  const rawPayload = body.subarray(5, 5 + frameLen);
  const trailing = body.subarray(5 + frameLen);

  let payload: Uint8Array;
  if (flag === 1) {
    if (rawPayload.length === 0) {
      payload = new Uint8Array(0);
    } else {
      payload = gunzipSync(rawPayload);
    }
  } else {
    payload = rawPayload;
  }

  return {
    compressedFlag: flag,
    payload,
    trailing,
  };
}

export function wrapGrpcFrame(
  payload: Uint8Array,
  compressedFlag: 0 | 1 = 0,
  trailing: Uint8Array = new Uint8Array(0)
): Uint8Array {
  const encodedPayload = compressedFlag === 1 ? gzipSync(payload) : payload;
  const frameLen = encodedPayload.length;
  const out = new Uint8Array(5 + frameLen + trailing.length);
  out[0] = compressedFlag;
  out[1] = (frameLen >>> 24) & 0xff;
  out[2] = (frameLen >>> 16) & 0xff;
  out[3] = (frameLen >>> 8) & 0xff;
  out[4] = frameLen & 0xff;
  out.set(encodedPayload, 5);
  if (trailing.length > 0) {
    out.set(trailing, 5 + frameLen);
  }
  return out;
}

export function buildEmptyGrpcFrame(
  compressedFlag: 0 | 1 = 0,
  trailing: Uint8Array = new Uint8Array(0)
): Uint8Array {
  return wrapGrpcFrame(new Uint8Array(0), compressedFlag, trailing);
}
