import { Gunzip, gzipSync } from 'fflate';

export const MAX_GRPC_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_GRPC_DECOMPRESSED_BYTES = 4 * 1024 * 1024; // 4 MiB

const GZIP_MIN_BYTES = 18; // 10-byte header + 8-byte trailer
const GZIP_STREAM_CHUNK_BYTES = 256;

export interface GrpcFrame {
  compressedFlag: 0 | 1;
  payload: Uint8Array;
  trailing: Uint8Array;
}

export interface UnwrapGrpcOptions {
  maxFrameBytes?: number;
  maxDecompressedBytes?: number;
}

function readGzipIsize(rawPayload: Uint8Array): number {
  const n = rawPayload.length;
  return (
    (rawPayload[n - 4]! |
      (rawPayload[n - 3]! << 8) |
      (rawPayload[n - 2]! << 16) |
      (rawPayload[n - 1]! << 24)) >>>
    0
  );
}

/**
 * Streaming, bounded gzip decompression that aborts immediately if cumulative output
 * exceeds `maxDecompressedBytes` or if the gzip trailer ISIZE exceeds the limit.
 */
function boundedGunzip(rawPayload: Uint8Array, maxDecompressedBytes: number): Uint8Array | null {
  if (rawPayload.length < GZIP_MIN_BYTES) {
    return null;
  }
  // Verify RFC 1952 gzip header magic (0x1f, 0x8b) and deflate method (0x08)
  if (rawPayload[0] !== 0x1f || rawPayload[1] !== 0x8b || rawPayload[2] !== 0x08) {
    return null;
  }

  // Reject forged or oversized ISIZE before allocating any decompression buffers
  const expectedIsize = readGzipIsize(rawPayload);
  if (expectedIsize > maxDecompressedBytes) {
    return null;
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let limitExceeded = false;
  let ended = false;

  const gunzip = new Gunzip((chunk, final) => {
    if (chunk.length > 0) {
      totalBytes += chunk.length;
      if (totalBytes > maxDecompressedBytes) {
        limitExceeded = true;
        throw new Error('GRPC_DECOMPRESS_LIMIT_EXCEEDED');
      }
      chunks.push(chunk.slice());
    }
    if (final) {
      ended = true;
    }
  });

  try {
    for (let offset = 0; offset < rawPayload.length; offset += GZIP_STREAM_CHUNK_BYTES) {
      const end = Math.min(offset + GZIP_STREAM_CHUNK_BYTES, rawPayload.length);
      gunzip.push(rawPayload.subarray(offset, end), end === rawPayload.length);
      if (limitExceeded) {
        return null;
      }
    }
  } catch {
    return null;
  }

  if (limitExceeded || !ended || (totalBytes >>> 0) !== expectedIsize) {
    return null;
  }

  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

export function unwrapGrpcFrame(
  body: unknown,
  httpStatus?: number,
  options: UnwrapGrpcOptions = {}
): GrpcFrame | null {
  if (typeof httpStatus === 'number' && httpStatus !== 200) {
    return null;
  }
  if (!(body instanceof Uint8Array) || body.length < 5) {
    return null;
  }

  const maxFrameBytes = options.maxFrameBytes ?? MAX_GRPC_FRAME_BYTES;
  const maxDecompressedBytes = options.maxDecompressedBytes ?? MAX_GRPC_DECOMPRESSED_BYTES;

  const flag = body[0];
  if (flag !== 0 && flag !== 1) {
    return null;
  }

  const frameLen =
    (((body[1]! << 24) >>> 0) + (body[2]! << 16) + (body[3]! << 8) + body[4]!) >>> 0;

  if (frameLen > maxFrameBytes || 5 + frameLen > body.length) {
    return null;
  }

  const rawPayload = body.subarray(5, 5 + frameLen);
  const trailing = body.subarray(5 + frameLen);

  let payload: Uint8Array;
  if (flag === 1) {
    if (rawPayload.length === 0) {
      payload = new Uint8Array(0);
    } else {
      const decompressed = boundedGunzip(rawPayload, maxDecompressedBytes);
      if (!decompressed) {
        return null;
      }
      payload = decompressed;
    }
  } else {
    if (frameLen > maxDecompressedBytes) {
      return null;
    }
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
