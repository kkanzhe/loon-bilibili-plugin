import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  buildEmptyGrpcFrame,
  MAX_GRPC_FRAME_BYTES,
  unwrapGrpcFrame,
  wrapGrpcFrame,
} from '../src/proto/grpc.js';
import {
  decodeFields,
  encodeFields,
  getLastBytes,
  getLastFixed32,
  getLastFixed64,
  getLastString,
  getLastVarint,
  getMergedMessageFields,
  makeBytesField,
  makeFixed32Field,
  makeFixed64Field,
  makeMessageField,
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
    const bigId = 114782732553975n;

    const encoded = encodeFields([
      makeVarintField(1, bigId),
      makeStringField(2, '空降助手 ⚡ Bilibili'),
      makeFixed32Field(3, fixed32),
      makeFixed64Field(4, fixed64),
      makeBytesField(5, new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
    ]);

    const decoded = decodeFields(encoded);
    expect(decoded).toHaveLength(5);
    expect(getLastVarint(decoded, 1)).toBe(bigId);
    expect(getLastString(decoded, 2)).toBe('空降助手 ⚡ Bilibili');
    expect(getLastFixed32(decoded, 3)).toEqual(fixed32);
    expect(getLastFixed64(decoded, 4)).toEqual(fixed64);
    expect(getLastBytes(decoded, 5)).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    expect(encodeFields(decoded)).toEqual(encoded);
  });

  it('strictly follows Protobuf last-one-wins semantics for repeated non-repeated scalar fields', () => {
    const encoded = encodeFields([
      makeVarintField(1, 111n),
      makeVarintField(1, 222n),
      makeVarintField(1, 333n),
      makeStringField(2, 'first'),
      makeStringField(2, 'second'),
      makeBytesField(3, new Uint8Array([1, 2])),
      makeBytesField(3, new Uint8Array([9, 8, 7])),
      makeFixed32Field(4, new Uint8Array([1, 1, 1, 1])),
      makeFixed32Field(4, new Uint8Array([2, 2, 2, 2])),
      makeFixed64Field(5, new Uint8Array([1, 1, 1, 1, 1, 1, 1, 1])),
      makeFixed64Field(5, new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9])),
    ]);

    const decoded = decodeFields(encoded);
    expect(getLastVarint(decoded, 1)).toBe(333n);
    expect(getLastString(decoded, 2)).toBe('second');
    expect(getLastBytes(decoded, 3)).toEqual(new Uint8Array([9, 8, 7]));
    expect(getLastFixed32(decoded, 4)).toEqual(new Uint8Array([2, 2, 2, 2]));
    expect(getLastFixed64(decoded, 5)).toEqual(new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
  });

  it('merges split non-repeated embedded message instances preserving repeated & unknown fields', () => {
    const encoded = encodeFields([
      makeMessageField(1, [
        makeVarintField(1, 10n),
        makeStringField(2, 'item-a'),
        makeVarintField(777, 1234n),
      ]),
      makeMessageField(1, [
        makeVarintField(1, 20n),
        makeStringField(2, 'item-b'),
        makeBytesField(778, new Uint8Array([0xaa, 0xbb])),
      ]),
    ]);

    const decoded = decodeFields(encoded);
    const merged = getMergedMessageFields(decoded, 1);
    expect(merged.found).toBe(true);
    expect(merged.instanceCount).toBe(2);
    // Singular scalar: last-one-wins
    expect(getLastVarint(merged.fields, 1)).toBe(20n);
    // Repeated string: both preserved in order
    const items = merged.fields.filter((f) => f.fieldNumber === 2).map((f) => getLastString([f], 2));
    expect(items).toEqual(['item-a', 'item-b']);
    // Unknown fields from both instances preserved
    expect(getLastVarint(merged.fields, 777)).toBe(1234n);
    expect(getLastBytes(merged.fields, 778)).toEqual(new Uint8Array([0xaa, 0xbb]));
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

    expect(getLastString(reparsed, 1)).toBe('keep-me');
    expect(getLastString(reparsed, 7)).toBeUndefined();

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

describe('gRPC framing & bounded streaming gzip decompression', () => {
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

  it('rejects 25-byte forged-ISIZE (64 MiB) gzip frame immediately without allocating', () => {
    const emptyGz = gzipSync(new Uint8Array(0)); // 20 bytes
    const forged = new Uint8Array(emptyGz);
    new DataView(forged.buffer).setUint32(forged.length - 4, 64 * 1024 * 1024, true);

    const frame = new Uint8Array(5 + forged.length); // 25 bytes total
    frame[0] = 1;
    frame[4] = forged.length;
    frame.set(forged, 5);

    expect(frame.length).toBe(25);
    expect(unwrapGrpcFrame(frame, 200)).toBeNull();
  });

  it('aborts real high-compression deflate zip bomb (16 MiB) even with forged ISIZE=0', () => {
    // Compress 16 MiB of zeros (~16 KiB gzip) and also forge ISIZE=0 to ensure streaming Gunzip stops it
    const bombGz = new Uint8Array(gzipSync(new Uint8Array(16 * 1024 * 1024)));
    expect(bombGz.length).toBeLessThan(32 * 1024);

    // Case A: honest ISIZE (16 MiB > 4 MiB limit)
    const frameHonest = new Uint8Array(5 + bombGz.length);
    frameHonest[0] = 1;
    new DataView(frameHonest.buffer).setUint32(1, bombGz.length, false);
    frameHonest.set(bombGz, 5);
    expect(unwrapGrpcFrame(frameHonest, 200)).toBeNull();

    // Case B: forged ISIZE = 0 so trailer check passes, forcing streaming Gunzip chunk guard to abort
    const forgedIsizeBomb = new Uint8Array(bombGz);
    new DataView(forgedIsizeBomb.buffer).setUint32(forgedIsizeBomb.length - 4, 0, true);
    const frameForged = new Uint8Array(5 + forgedIsizeBomb.length);
    frameForged[0] = 1;
    new DataView(frameForged.buffer).setUint32(1, forgedIsizeBomb.length, false);
    frameForged.set(forgedIsizeBomb, 5);
    expect(unwrapGrpcFrame(frameForged, 200)).toBeNull();
  });

  it('enforces exact maxDecompressedBytes and maxFrameBytes limits', () => {
    const payload = new Uint8Array(1024).fill(0x41);
    const frame = wrapGrpcFrame(payload, 1);

    expect(unwrapGrpcFrame(frame, 200, { maxDecompressedBytes: 1024 })?.payload).toEqual(payload);
    expect(unwrapGrpcFrame(frame, 200, { maxDecompressedBytes: 1023 })).toBeNull();

    // Header claiming frameLen > MAX_GRPC_FRAME_BYTES
    const hugeHeader = new Uint8Array(16);
    hugeHeader[0] = 0;
    new DataView(hugeHeader.buffer).setUint32(1, MAX_GRPC_FRAME_BYTES + 1, false);
    expect(unwrapGrpcFrame(hugeHeader, 200)).toBeNull();
  });

  it('rejects empty and non-empty gzip frames truncated by 1..8 bytes (incomplete RFC 1952 trailer)', () => {
    const makeRawGrpcFrame = (inner: Uint8Array): Uint8Array => {
      const frame = new Uint8Array(5 + inner.length);
      frame[0] = 1;
      new DataView(frame.buffer).setUint32(1, inner.length, false);
      frame.set(inner, 5);
      return frame;
    };

    const samples = [
      new Uint8Array(0),
      encodeFields([makeStringField(1, 'bilibili-grpc-payload'), makeVarintField(2, 123456n)]),
    ];

    for (const sample of samples) {
      const validGz = gzipSync(sample);
      expect(unwrapGrpcFrame(makeRawGrpcFrame(validGz), 200)?.payload).toEqual(sample);

      for (let cut = 1; cut <= 8; cut += 1) {
        const truncated = validGz.subarray(0, validGz.length - cut);
        expect(
          unwrapGrpcFrame(makeRawGrpcFrame(truncated), 200),
          `sample len=${sample.length} truncated by ${cut} byte(s) must return null`
        ).toBeNull();
      }
    }
  });

  it('rejects trailing garbage, 1-bit CRC32 corruption, ISIZE corruption, and malformed RFC 1952 headers', () => {
    const makeRawGrpcFrame = (inner: Uint8Array): Uint8Array => {
      const frame = new Uint8Array(5 + inner.length);
      frame[0] = 1;
      new DataView(frame.buffer).setUint32(1, inner.length, false);
      frame.set(inner, 5);
      return frame;
    };

    const payload = encodeFields([makeStringField(1, 'integrity-check')]);
    const validGz = gzipSync(payload);

    // Trailing 1 byte of garbage after valid 8-byte trailer
    const withGarbage = new Uint8Array(validGz.length + 1);
    withGarbage.set(validGz, 0);
    withGarbage[validGz.length] = 0x00;
    expect(unwrapGrpcFrame(makeRawGrpcFrame(withGarbage), 200)).toBeNull();

    // 1-bit flip in CRC32 (offset length - 8)
    const badCrc = new Uint8Array(validGz);
    badCrc[badCrc.length - 8] = badCrc[badCrc.length - 8]! ^ 0x01;
    expect(unwrapGrpcFrame(makeRawGrpcFrame(badCrc), 200)).toBeNull();

    // 1-bit flip in ISIZE (offset length - 4)
    const badIsize = new Uint8Array(validGz);
    badIsize[badIsize.length - 4] = badIsize[badIsize.length - 4]! ^ 0x01;
    expect(unwrapGrpcFrame(makeRawGrpcFrame(badIsize), 200)).toBeNull();

    // Reserved FLG bit (bit 5) set
    const badFlg = new Uint8Array(validGz);
    badFlg[3] = badFlg[3]! | 0x20;
    expect(unwrapGrpcFrame(makeRawGrpcFrame(badFlg), 200)).toBeNull();

    // Truncated header (only 9 bytes)
    expect(unwrapGrpcFrame(makeRawGrpcFrame(validGz.subarray(0, 9)), 200)).toBeNull();

    // Unterminated FNAME in header
    const badFname = new Uint8Array([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 3, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69]);
    expect(unwrapGrpcFrame(makeRawGrpcFrame(badFname), 200)).toBeNull();

    // Valid concatenated 2-member gzip succeeds; truncating 2nd member by 1 byte fails
    const gz1 = gzipSync(new Uint8Array([1, 2, 3]));
    const gz2 = gzipSync(new Uint8Array([4, 5, 6]));
    const multi = new Uint8Array(gz1.length + gz2.length);
    multi.set(gz1, 0);
    multi.set(gz2, gz1.length);
    expect(unwrapGrpcFrame(makeRawGrpcFrame(multi), 200)?.payload).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
    expect(unwrapGrpcFrame(makeRawGrpcFrame(multi.subarray(0, multi.length - 1)), 200)).toBeNull();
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
