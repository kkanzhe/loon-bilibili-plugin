export const WIRE_TYPE_VARINT = 0 as const;
export const WIRE_TYPE_FIXED64 = 1 as const;
export const WIRE_TYPE_BYTES = 2 as const;
export const WIRE_TYPE_FIXED32 = 5 as const;

export type WireType =
  | typeof WIRE_TYPE_VARINT
  | typeof WIRE_TYPE_FIXED64
  | typeof WIRE_TYPE_BYTES
  | typeof WIRE_TYPE_FIXED32;

export interface ProtoField {
  fieldNumber: number;
  wireType: WireType;
  /** Exact raw slice (tag + payload) preserved for unmodified fields */
  raw?: Uint8Array;
  /** Decoded unsigned 64-bit varint for wireType === 0 */
  varint?: bigint;
  /** Value bytes for wireType === 2, 1 (len 8), or 5 (len 4) */
  bytes?: Uint8Array;
}

interface TextCodecLike {
  TextEncoder?: new () => { encode(input: string): Uint8Array };
  TextDecoder?: new () => { decode(input: Uint8Array): string };
}

const globalCodecs = globalThis as unknown as TextCodecLike;
const cachedEncoder =
  typeof globalCodecs.TextEncoder === 'function' ? new globalCodecs.TextEncoder() : null;
const cachedDecoder =
  typeof globalCodecs.TextDecoder === 'function' ? new globalCodecs.TextDecoder() : null;

export function encodeUtf8(text: string): Uint8Array {
  if (cachedEncoder) {
    return cachedEncoder.encode(text);
  }
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp <= 0x7f) {
      out.push(cp);
    } else if (cp <= 0x7ff) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

export function decodeUtf8(bytes: Uint8Array): string {
  if (cachedDecoder) {
    return cachedDecoder.decode(bytes);
  }
  let result = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      result += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      result += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      result += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      result += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      result += '\ufffd';
    }
  }
  return result;
}

export function readVarint(buf: Uint8Array, offset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos]!;
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: BigInt.asUintN(64, result), nextOffset: pos };
    }
    shift += 7n;
    if (shift >= 70n) {
      throw new Error('Protobuf varint exceeds 10 bytes');
    }
  }
  throw new Error('Truncated protobuf varint');
}

export function writeVarint(value: bigint | number, out: number[]): void {
  let v = BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(value));
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

export function decodeFields(buf: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;

  while (offset < buf.length) {
    const startOffset = offset;
    const tagRes = readVarint(buf, offset);
    offset = tagRes.nextOffset;

    const tag = tagRes.value;
    const wireTypeNum = Number(tag & 0x7n);
    const fieldNumber = Number(tag >> 3n);
    if (fieldNumber <= 0) {
      throw new Error(`Invalid protobuf field number: ${fieldNumber}`);
    }

    if (wireTypeNum === WIRE_TYPE_VARINT) {
      const valRes = readVarint(buf, offset);
      offset = valRes.nextOffset;
      fields.push({
        fieldNumber,
        wireType: WIRE_TYPE_VARINT,
        varint: valRes.value,
        raw: buf.subarray(startOffset, offset),
      });
    } else if (wireTypeNum === WIRE_TYPE_FIXED64) {
      if (offset + 8 > buf.length) {
        throw new Error('Truncated protobuf fixed64 field');
      }
      const bytes = buf.subarray(offset, offset + 8);
      offset += 8;
      fields.push({
        fieldNumber,
        wireType: WIRE_TYPE_FIXED64,
        bytes,
        raw: buf.subarray(startOffset, offset),
      });
    } else if (wireTypeNum === WIRE_TYPE_BYTES) {
      const lenRes = readVarint(buf, offset);
      offset = lenRes.nextOffset;
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || len < 0 || offset + len > buf.length) {
        throw new Error(`Truncated protobuf length-delimited field (len=${len})`);
      }
      const bytes = buf.subarray(offset, offset + len);
      offset += len;
      fields.push({
        fieldNumber,
        wireType: WIRE_TYPE_BYTES,
        bytes,
        raw: buf.subarray(startOffset, offset),
      });
    } else if (wireTypeNum === WIRE_TYPE_FIXED32) {
      if (offset + 4 > buf.length) {
        throw new Error('Truncated protobuf fixed32 field');
      }
      const bytes = buf.subarray(offset, offset + 4);
      offset += 4;
      fields.push({
        fieldNumber,
        wireType: WIRE_TYPE_FIXED32,
        bytes,
        raw: buf.subarray(startOffset, offset),
      });
    } else {
      throw new Error(`Unsupported protobuf wireType: ${wireTypeNum}`);
    }
  }

  return fields;
}

export function encodeFields(fields: readonly ProtoField[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  for (const field of fields) {
    if (field.raw) {
      chunks.push(field.raw);
      totalLength += field.raw.length;
      continue;
    }

    const tag = (BigInt(field.fieldNumber) << 3n) | BigInt(field.wireType);
    const header: number[] = [];
    writeVarint(tag, header);

    if (field.wireType === WIRE_TYPE_VARINT) {
      writeVarint(field.varint ?? 0n, header);
      const chunk = new Uint8Array(header);
      chunks.push(chunk);
      totalLength += chunk.length;
    } else if (field.wireType === WIRE_TYPE_BYTES) {
      const payload = field.bytes ?? new Uint8Array(0);
      writeVarint(payload.length, header);
      const headChunk = new Uint8Array(header);
      chunks.push(headChunk, payload);
      totalLength += headChunk.length + payload.length;
    } else if (field.wireType === WIRE_TYPE_FIXED64) {
      const payload = field.bytes ?? new Uint8Array(8);
      if (payload.length !== 8) {
        throw new Error(`fixed64 field ${field.fieldNumber} must be 8 bytes`);
      }
      const headChunk = new Uint8Array(header);
      chunks.push(headChunk, payload);
      totalLength += headChunk.length + 8;
    } else if (field.wireType === WIRE_TYPE_FIXED32) {
      const payload = field.bytes ?? new Uint8Array(4);
      if (payload.length !== 4) {
        throw new Error(`fixed32 field ${field.fieldNumber} must be 4 bytes`);
      }
      const headChunk = new Uint8Array(header);
      chunks.push(headChunk, payload);
      totalLength += headChunk.length + 4;
    }
  }

  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

export function makeVarintField(fieldNumber: number, value: bigint | number): ProtoField {
  return {
    fieldNumber,
    wireType: WIRE_TYPE_VARINT,
    varint: BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(value)),
  };
}

export function makeBytesField(fieldNumber: number, bytes: Uint8Array): ProtoField {
  return {
    fieldNumber,
    wireType: WIRE_TYPE_BYTES,
    bytes,
  };
}

export function makeMessageField(fieldNumber: number, nestedFields: readonly ProtoField[]): ProtoField {
  return makeBytesField(fieldNumber, encodeFields(nestedFields));
}

export function makeStringField(fieldNumber: number, value: string): ProtoField {
  return makeBytesField(fieldNumber, encodeUtf8(value));
}

export function makeFixed32Field(fieldNumber: number, bytes: Uint8Array): ProtoField {
  return {
    fieldNumber,
    wireType: WIRE_TYPE_FIXED32,
    bytes,
  };
}

export function makeFixed64Field(fieldNumber: number, bytes: Uint8Array): ProtoField {
  return {
    fieldNumber,
    wireType: WIRE_TYPE_FIXED64,
    bytes,
  };
}

export function hasField(fields: readonly ProtoField[], fieldNumber: number): boolean {
  return fields.some((f) => f.fieldNumber === fieldNumber);
}

/**
 * Returns true if any wire instance of a nested message field has a non-empty payload.
 */
export function hasNonEmptyMessageField(fields: readonly ProtoField[], fieldNumber: number): boolean {
  return fields.some(
    (f) => f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && Boolean(f.bytes && f.bytes.length > 0)
  );
}

/**
 * Protobuf last-one-wins: returns the last wire occurrence of `fieldNumber`.
 */
export function getLastField(fields: readonly ProtoField[], fieldNumber: number): ProtoField | undefined {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    const f = fields[i]!;
    if (f.fieldNumber === fieldNumber) return f;
  }
  return undefined;
}

/**
 * Protobuf last-one-wins for non-repeated varint scalar fields.
 */
export function getLastVarint(fields: readonly ProtoField[], fieldNumber: number): bigint | undefined {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    const f = fields[i]!;
    if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_VARINT) {
      return f.varint;
    }
  }
  return undefined;
}

/**
 * Protobuf last-one-wins for non-repeated fixed32 scalar fields.
 */
export function getLastFixed32(fields: readonly ProtoField[], fieldNumber: number): Uint8Array | undefined {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    const f = fields[i]!;
    if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_FIXED32) {
      return f.bytes;
    }
  }
  return undefined;
}

/**
 * Protobuf last-one-wins for non-repeated fixed64 scalar fields.
 */
export function getLastFixed64(fields: readonly ProtoField[], fieldNumber: number): Uint8Array | undefined {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    const f = fields[i]!;
    if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_FIXED64) {
      return f.bytes;
    }
  }
  return undefined;
}

/**
 * Protobuf last-one-wins for non-repeated bytes scalar fields.
 */
export function getLastBytes(fields: readonly ProtoField[], fieldNumber: number): Uint8Array | undefined {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    const f = fields[i]!;
    if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES) {
      return f.bytes;
    }
  }
  return undefined;
}

/**
 * Protobuf last-one-wins for non-repeated UTF-8 string scalar fields.
 */
export function getLastString(fields: readonly ProtoField[], fieldNumber: number): string | undefined {
  const bytes = getLastBytes(fields, fieldNumber);
  return bytes ? decodeUtf8(bytes) : undefined;
}

/**
 * Protobuf Message::MergeFrom semantics for non-repeated embedded message fields:
 * concatenates decoded fields from all wire occurrences of `fieldNumber` in wire order.
 * - Singular scalars from later occurrences naturally win under last-one-wins.
 * - Repeated fields are concatenated in wire order.
 * - Unknown fields from every occurrence are preserved byte-for-byte.
 */
export function getMergedMessageFields(
  fields: readonly ProtoField[],
  fieldNumber: number
): { found: boolean; fields: ProtoField[]; instanceCount: number } {
  const merged: ProtoField[] = [];
  let instanceCount = 0;
  for (const field of fields) {
    if (field.fieldNumber === fieldNumber && field.wireType === WIRE_TYPE_BYTES && field.bytes) {
      instanceCount += 1;
      if (field.bytes.length > 0) {
        merged.push(...decodeFields(field.bytes));
      }
    }
  }
  return { found: instanceCount > 0, fields: merged, instanceCount };
}

export function removeFields(
  fields: readonly ProtoField[],
  fieldNumbers: ReadonlySet<number> | readonly number[]
): { fields: ProtoField[]; removed: number } {
  const set = fieldNumbers instanceof Set ? fieldNumbers : new Set(fieldNumbers);
  const next: ProtoField[] = [];
  let removed = 0;
  for (const field of fields) {
    if (set.has(field.fieldNumber)) {
      removed += 1;
    } else {
      next.push(field);
    }
  }
  return { fields: next, removed };
}

export function filterFields(
  fields: readonly ProtoField[],
  fieldNumber: number,
  keepPredicate: (field: ProtoField) => boolean
): { fields: ProtoField[]; removed: number } {
  const next: ProtoField[] = [];
  let removed = 0;
  for (const field of fields) {
    if (field.fieldNumber === fieldNumber) {
      if (keepPredicate(field)) {
        next.push(field);
      } else {
        removed += 1;
      }
    } else {
      next.push(field);
    }
  }
  return { fields: next, removed };
}

export function mapNestedMessageFields(
  fields: readonly ProtoField[],
  fieldNumber: number,
  transformer: (nested: ProtoField[]) => { fields: ProtoField[]; changed: boolean } | null
): { fields: ProtoField[]; changed: boolean } {
  let changed = false;
  const next: ProtoField[] = [];
  for (const field of fields) {
    if (field.fieldNumber === fieldNumber && field.wireType === WIRE_TYPE_BYTES && field.bytes) {
      try {
        const decoded = decodeFields(field.bytes);
        const res = transformer(decoded);
        if (res === null) {
          changed = true;
          continue;
        }
        if (res.changed) {
          changed = true;
          next.push(makeMessageField(fieldNumber, res.fields));
        } else {
          next.push(field);
        }
      } catch {
        // Never corrupt unexpected wire payloads
        next.push(field);
      }
    } else {
      next.push(field);
    }
  }
  return { fields: next, changed };
}

export function setOrReplaceField(
  fields: readonly ProtoField[],
  fieldNumber: number,
  replacement: ProtoField
): ProtoField[] {
  let replaced = false;
  const next: ProtoField[] = [];
  for (const field of fields) {
    if (field.fieldNumber === fieldNumber) {
      if (!replaced) {
        next.push(replacement);
        replaced = true;
      }
    } else {
      next.push(field);
    }
  }
  if (!replaced) {
    next.push(replacement);
  }
  return next;
}
