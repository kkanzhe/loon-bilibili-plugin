import { gzipSync, Inflate } from 'fflate';

export const MAX_GRPC_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_GRPC_DECOMPRESSED_BYTES = 4 * 1024 * 1024; // 4 MiB

const GZIP_MIN_BYTES = 18; // 10-byte RFC 1952 header + 8-byte trailer (CRC32 + ISIZE)
const GZIP_STREAM_CHUNK_BYTES = 4096;
const FAST_GZIP_THRESHOLD_BYTES = 16 * 1024;

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function updateCrc32(current: number, chunk: Uint8Array): number {
  let c = (current ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i += 1) {
    c = (CRC32_TABLE[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readUint16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

/**
 * Parses and validates an RFC 1952 gzip member header starting at `start`.
 * Returns the exact byte offset where the DEFLATE stream begins, or `null` if invalid/truncated.
 */
function parseGzipHeader(buf: Uint8Array, start: number): number | null {
  if (start + 10 > buf.length) {
    return null;
  }
  // ID1 = 0x1f, ID2 = 0x8b, CM = 0x08 (DEFLATE)
  if (buf[start] !== 0x1f || buf[start + 1] !== 0x8b || buf[start + 2] !== 0x08) {
    return null;
  }

  const flg = buf[start + 3]!;
  // RFC 1952 §2.3.1: reserved FLG bits 5..7 MUST be zero
  if ((flg & 0xe0) !== 0) {
    return null;
  }

  let pos = start + 10;

  // FEXTRA
  if ((flg & 0x04) !== 0) {
    if (pos + 2 > buf.length) return null;
    const xlen = readUint16LE(buf, pos);
    pos += 2 + xlen;
    if (pos > buf.length) return null;
  }

  // FNAME (zero-terminated)
  if ((flg & 0x08) !== 0) {
    while (pos < buf.length && buf[pos] !== 0) {
      pos += 1;
    }
    if (pos >= buf.length) return null;
    pos += 1;
  }

  // FCOMMENT (zero-terminated)
  if ((flg & 0x10) !== 0) {
    while (pos < buf.length && buf[pos] !== 0) {
      pos += 1;
    }
    if (pos >= buf.length) return null;
    pos += 1;
  }

  // FHCRC (CRC16 = low 16 bits of CRC32 over all header bytes preceding FHCRC)
  if ((flg & 0x02) !== 0) {
    if (pos + 2 > buf.length) return null;
    const expectedCrc16 = readUint16LE(buf, pos);
    const actualCrc16 = updateCrc32(0, buf.subarray(start, pos)) & 0xffff;
    if (expectedCrc16 !== actualCrc16) return null;
    pos += 2;
  }

  // Must still have at least 8 bytes left for the RFC 1952 trailer (CRC32 + ISIZE)
  if (pos + 8 > buf.length) {
    return null;
  }

  return pos;
}

interface FflateInflateInternals {
  s?: {
    f?: number;
    l?: unknown;
    p?: number;
  };
  p?: Uint8Array;
}

export interface GrpcFrame {
  compressedFlag: 0 | 1;
  payload: Uint8Array;
  trailing: Uint8Array;
}

export interface UnwrapGrpcOptions {
  maxFrameBytes?: number;
  maxDecompressedBytes?: number;
}

/**
 * Strict RFC 1952 streaming, bounded gzip decompression:
 * - Parses and validates each member header (magic, reserved FLG bits, FEXTRA/FNAME/FCOMMENT/FHCRC).
 * - Streams DEFLATE in 256-byte chunks via `fflate.Inflate`, immediately aborting if cumulative
 *   decompressed output exceeds `maxDecompressedBytes` (preventing zip-bomb OOM).
 * - Tracks the exact byte-aligned end of each DEFLATE block (`BFINAL=1`) and verifies that a full
 *   8-byte trailer (4-byte CRC32 + 4-byte ISIZE) exists at that exact offset and matches the
 *   decompressed member bytes.
 * - Supports concatenated multi-member gzip streams and rejects any truncated trailer or trailing garbage.
 */
export function boundedGunzip(
  rawPayload: Uint8Array,
  maxDecompressedBytes = MAX_GRPC_DECOMPRESSED_BYTES
): Uint8Array | null {
  if (rawPayload.length < GZIP_MIN_BYTES) {
    return null;
  }

  const allChunks: Uint8Array[] = [];
  let totalBytes = 0;
  let offset = 0;

  while (offset < rawPayload.length) {
    const deflateStart = parseGzipHeader(rawPayload, offset);
    if (deflateStart === null) {
      return null;
    }

    let memberBytes = 0;
    let memberCrc = 0;
    let limitExceeded = false;

    const inflator = new Inflate((chunk) => {
      if (chunk.length > 0) {
        memberBytes += chunk.length;
        totalBytes += chunk.length;
        if (totalBytes > maxDecompressedBytes) {
          limitExceeded = true;
          throw new Error('GRPC_DECOMPRESS_LIMIT_EXCEEDED');
        }
        memberCrc = updateCrc32(memberCrc, chunk);
        allChunks.push(chunk.slice());
      }
    });

    const internal = inflator as unknown as FflateInflateInternals;
    let pushedEnd = deflateStart;

    try {
      while (pushedEnd < rawPayload.length) {
        const chunkEnd = Math.min(pushedEnd + GZIP_STREAM_CHUNK_BYTES, rawPayload.length);
        inflator.push(rawPayload.subarray(pushedEnd, chunkEnd), false);
        pushedEnd = chunkEnd;
        if (limitExceeded) {
          return null;
        }
        if (internal.s?.f && !internal.s.l) {
          break;
        }
      }
    } catch {
      return null;
    }

    if (limitExceeded) {
      return null;
    }

    const state = internal.s;
    const pending = internal.p;
    // DEFLATE must have cleanly reached BFINAL=1 with no pending incomplete block state
    if (!state || !state.f || state.l || !(pending instanceof Uint8Array)) {
      return null;
    }

    const bitPos = typeof state.p === 'number' ? state.p : 0;
    const padBytes = (bitPos + 7) >> 3;
    const unconsumedInPending = pending.length - padBytes;
    if (unconsumedInPending < 0) {
      return null;
    }

    const deflateEnd = pushedEnd - unconsumedInPending;
    // Strict RFC 1952 §2.3.1: full 8-byte trailer MUST be present immediately after DEFLATE end
    if (deflateEnd < deflateStart || deflateEnd + 8 > rawPayload.length) {
      return null;
    }

    const expectedCrc = readUint32LE(rawPayload, deflateEnd);
    const expectedIsize = readUint32LE(rawPayload, deflateEnd + 4);
    if ((memberCrc >>> 0) !== expectedCrc || (memberBytes >>> 0) !== expectedIsize) {
      return null;
    }

    offset = deflateEnd + 8;
  }

  if (offset !== rawPayload.length) {
    return null;
  }

  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of allChunks) {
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
  const encodedPayload =
    compressedFlag === 1
      ? payload.length > FAST_GZIP_THRESHOLD_BYTES
        ? gzipSync(payload, { level: 1 })
        : gzipSync(payload)
      : payload;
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
