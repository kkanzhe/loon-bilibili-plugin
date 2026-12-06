import { describe, expect, it } from 'vitest';
import { buildEmptyGrpcFrame, unwrapGrpcFrame, wrapGrpcFrame } from '../src/proto/grpc.js';
import {
  decodeFields,
  encodeFields,
  getFirstBytes,
  getFirstString,
  getFirstVarint,
  makeBytesField,
  makeFixed32Field,
  makeFixed64Field,
  makeStringField,
  makeVarintField,
  removeFields,
  WIRE_TYPE_BYTES,
  WIRE_TYPE_FIXED32,
  WIRE_TYPE_FIXED64,
  WIRE_TYPE_VARINT,
} from '../src/proto/wire.js';

describe('Protobuf wire codec', () => {
  it('round-trips varint, fixed32, fixed64, and UTF-8 bytes fields', () => {
    const fixed32 = new Uint8Array([0x12, 0x34, 0x56, 0x78]);
    const fixed64 = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
    const bigId = 114579232987394n;

    const encoded = encodeFields([
      makeVarintField(1, bigId),
      makeStringField(2, '空降助手 ⚡ Bilibili'),
      makeFixed32Field(3, fixed32),
      makeFixed64Field(4, fixed64),
      makeBytesField(5, new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
    ]);

    const decoded = decodeFields(encoded);
    expect(decoded).toHaveLength(5);
    expect(getFirstVarint(decoded, 1)).toBe(bigId);
    expect(getFirstString(decoded, 2)).toBe('空降助手 ⚡ Bilibili');
    expect(decoded[2]?.wireType).toBe(WIRE_TYPE_FIXED32);
    expect(decoded[2]?.bytes).toEqual(fixed32);
    expect(decoded[3]?.wireType).toBe(WIRE_TYPE_FIXED64);
    expect(decoded[3]?.bytes).toEqual(fixed64);
    expect(getFirstBytes(decoded, 5)).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    expect(encodeFields(decoded)).toEqual(encoded);
  });

  it('preserves unknown fields (tag 777 varint/fixed32/fixed64/bytes) byte-for-byte after mutating other fields', () => {
    const unknownVarint = makeVarintField(777, 987654321012345n);
    const unknownFixed32 = makeFixed32Field(778, new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));
    const unknownFixed64 = makeFixed64Field(
      779,
      new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])
    );
    const unknownBytes = makeBytesField(780, new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x01]));

    const original = encodeFields([
      makeStringField(1, 'keep-me'),
      makeStringField(7, 'ad-to-remove'),
      unknownVarint,
      unknownFixed32,
      unknownFixed64,
      unknownBytes,
    ]);

    const decoded = decodeFields(original);
    const { fields: mutated, removed } = removeFields(decoded, [7]);
    expect(removed).toBe(1);

    const reEncoded = encodeFields(mutated);
    const reparsed = decodeFields(reEncoded);

    expect(getFirstString(reparsed, 1)).toBe('keep-me');
    expect(getFirstString(reparsed, 7)).toBeUndefined();

    const f777 = reparsed.find((f) => f.fieldNumber === 777);
    const f778 = reparsed.find((f) => f.fieldNumber === 778);
    const f779 = reparsed.find((f) => f.fieldNumber === 779);
    const f780 = reparsed.find((f) => f.fieldNumber === 780);

    expect(f777?.wireType).toBe(WIRE_TYPE_VARINT);
    expect(f777?.varint).toBe(987654321012345n);
    expect(f777?.raw).toEqual(encodeFields([unknownVarint]));

    expect(f778?.wireType).toBe(WIRE_TYPE_FIXED32);
    expect(f778?.raw).toEqual(encodeFields([unknownFixed32]));

    expect(f779?.wireType).toBe(WIRE_TYPE_FIXED64);
    expect(f779?.raw).toEqual(encodeFields([unknownFixed64]));

    expect(f780?.wireType).toBe(WIRE_TYPE_BYTES);
    expect(f780?.raw).toEqual(encodeFields([unknownBytes]));
  });
});

describe('gRPC framing', () => {
  it('round-trips uncompressed frames (compressedFlag = 0)', () => {
    const payload = encodeFields([makeStringField(1, 'hello grpc')]);
    const frameBytes = wrapGrpcFrame(payload, 0);
    expect(frameBytes[0]).toBe(0);

    const unwrapped = unwrapGrpcFrame(frameBytes, 200);
    expect(unwrapped).not.toBeNull();
    expect(unwrapped?.compressedFlag).toBe(0);
    expect(unwrapped?.payload).toEqual(payload);
  });

  it('round-trips gzip-compressed frames (compressedFlag = 1) and preserves flag & trailing bytes', () => {
    const payload = encodeFields([makeStringField(1, 'hello compressed bilibili grpc '.repeat(20))]);
    const trailing = new Uint8Array([0x80, 0x00, 0x00, 0x00, 0x02, 0x6f, 0x6b]);
    const frameBytes = wrapGrpcFrame(payload, 1, trailing);
    expect(frameBytes[0]).toBe(1);

    const unwrapped = unwrapGrpcFrame(frameBytes, 200);
    expect(unwrapped).not.toBeNull();
    expect(unwrapped?.compressedFlag).toBe(1);
    expect(unwrapped?.payload).toEqual(payload);
    expect(unwrapped?.trailing).toEqual(trailing);

    const rewrapped = wrapGrpcFrame(unwrapped!.payload, unwrapped!.compressedFlag, unwrapped!.trailing);
    expect(rewrapped[0]).toBe(1);
    const unwrappedAgain = unwrapGrpcFrame(rewrapped, 200);
    expect(unwrappedAgain?.payload).toEqual(payload);
    expect(unwrappedAgain?.trailing).toEqual(trailing);
  });

  it('builds valid empty gRPC frames for both compressedFlag=0 and compressedFlag=1', () => {
    const emptyRaw = buildEmptyGrpcFrame(0);
    expect(emptyRaw).toEqual(new Uint8Array([0, 0, 0, 0, 0]));
    expect(unwrapGrpcFrame(emptyRaw, 200)?.payload.length).toBe(0);

    const emptyGzip = buildEmptyGrpcFrame(1);
    expect(emptyGzip[0]).toBe(1);
    const decoded = unwrapGrpcFrame(emptyGzip, 200);
    expect(decoded?.compressedFlag).toBe(1);
    expect(decoded?.payload.length).toBe(0);
  });

  it('returns null gracefully on 0-byte, truncated, non-Uint8Array, invalid flag, or HTTP 500', () => {
    expect(unwrapGrpcFrame(new Uint8Array(0), 200)).toBeNull();
    expect(unwrapGrpcFrame(new Uint8Array([0, 0, 0]), 200)).toBeNull();
    expect(unwrapGrpcFrame(new Uint8Array([0, 0, 0, 0, 10, 1, 2, 3]), 200)).toBeNull();
    expect(unwrapGrpcFrame(new Uint8Array([2, 0, 0, 0, 0]), 200)).toBeNull();
    expect(unwrapGrpcFrame('not-bytes', 200)).toBeNull();
    expect(unwrapGrpcFrame(buildEmptyGrpcFrame(0), 500)).toBeNull();
  });
});
