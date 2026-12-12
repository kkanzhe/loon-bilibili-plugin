import { describe, expect, it } from 'vitest';
import { decodeDmSegMobileReq, handleSponsorBlockRequest, handleSponsorBlockResponse } from '../src/handlers/sponsorblock.js';
import { createLogger, DEFAULT_CONFIG, httpGet } from '../src/loon/runtime.js';
import { unwrapGrpcFrame, wrapGrpcFrame } from '../src/proto/grpc.js';
import {
  decodeFields,
  encodeFields,
  getLastBytes,
  getLastString,
  getLastVarint,
  makeBytesField,
  makeMessageField,
  makeStringField,
  makeVarintField,
  writeVarint,
} from '../src/proto/wire.js';
import { fetchSegmentsForVideo } from '../src/sponsorblock/client.js';
import {
  extractFirstDmSegOid,
  injectDmSegMobile,
  scanDmSegMobileWire,
} from '../src/sponsorblock/injector.js';

function buildRealisticDanmakuElem(idx: number, oid: bigint, progressMs: number, content: string) {
  const id = 1882977440000000000n + BigInt(idx);
  return makeMessageField(1, [
    makeVarintField(1, id),
    makeVarintField(2, progressMs),
    makeVarintField(3, 1),
    makeVarintField(4, 25),
    makeVarintField(5, 16777215),
    makeStringField(6, '9bdfb85c'),
    makeStringField(7, content),
    makeVarintField(8, 1751559602 + idx),
    makeVarintField(9, 10),
    makeStringField(12, id.toString()),
    makeVarintField(13, 1048576),
    makeStringField(20, '0'),
    makeStringField(21, '0'),
    makeVarintField(25, 1),
    makeVarintField(26, oid),
    makeVarintField(27, 1),
  ]);
}

function encodePackedInt64(values: number[]): Uint8Array {
  const out: number[] = [];
  for (const v of values) {
    writeVarint(v, out);
  }
  return new Uint8Array(out);
}

describe('SponsorBlock danmaku non-loss regression tests', () => {
  it('preserves 100% of 10,000 original danmaku, UTF-8/emoji, segment_rules, colorful_src, and unknown fields in wire order without re-decoding', () => {
    const oid = 30808542485n;
    const origCount = 10_000;
    const elems = [];
    for (let i = 0; i < origCount; i += 1) {
      const text = i % 500 === 0 ? `高能名场面 🚀🔥 第${i}条` : `普通弹幕#${i}`;
      elems.push(buildRealisticDanmakuElem(i, oid, (i * 35) % 359_000, text));
    }

    const segmentRules = makeBytesField(4, encodePackedInt64([0, 360000]));
    const colorfulSrc = makeMessageField(5, [
      makeVarintField(1, 60001),
      makeStringField(2, '{"fill_color":"http://i0.hdslb.com/bfs/dm/test.png"}'),
    ]);
    const unknownTail = makeBytesField(999, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    const rawPayload = encodeFields([...elems, segmentRules, colorfulSrc, unknownTail]);
    expect(extractFirstDmSegOid(rawPayload)).toBe(oid.toString());

    const segments = [
      { start: 30, end: 60, category: 'sponsor', videoDuration: 240 },
    ];
    const t0 = performance.now();
    const res = injectDmSegMobile(rawPayload, segments, 1, oid.toString(), 1751600000);
    const elapsedMs = performance.now() - t0;
    expect(res.changed).toBe(true);
    // Zero-alloc scanner + raw splice must complete well under 250ms even in CI/test environment
    expect(elapsedMs).toBeLessThan(250);

    // Round-trip through gzip gRPC frame (flag=1) using fast level-1 compression
    const framed = wrapGrpcFrame(res.payload, 1);
    const unwrapped = unwrapGrpcFrame(framed, 200);
    expect(unwrapped).not.toBeNull();
    expect(unwrapped!.compressedFlag).toBe(1);

    const outFields = decodeFields(unwrapped!.payload);
    const outElems = outFields.filter((f) => f.fieldNumber === 1);
    expect(outElems).toHaveLength(origCount + 3);

    // Wire grouping: injected field 1 elems MUST be placed right after existing field 1 elems,
    // BEFORE field 4 (segment_rules), field 5 (colorful_src), and field 999 (unknown)!
    const firstNonElemIdx = outFields.findIndex((f) => f.fieldNumber !== 1);
    expect(firstNonElemIdx).toBe(origCount + 3);
    expect(outFields[firstNonElemIdx]?.fieldNumber).toBe(4);
    expect(outFields[firstNonElemIdx + 1]?.fieldNumber).toBe(5);
    expect(outFields[firstNonElemIdx + 2]?.fieldNumber).toBe(999);
    expect(getLastBytes(outFields, 999)).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    // Original danmaku preserved bit-for-bit (spot check first, middle emoji, last original)
    const firstOrig = decodeFields(outElems[0]!.bytes!);
    expect(getLastString(firstOrig, 7)).toBe('高能名场面 🚀🔥 第0条');
    const midOrig = decodeFields(outElems[5000]!.bytes!);
    expect(getLastString(midOrig, 7)).toBe('高能名场面 🚀🔥 第5000条');
    const lastOrig = decodeFields(outElems[origCount - 1]!.bytes!);
    expect(getLastString(lastOrig, 7)).toBe(`普通弹幕#${origCount - 1}`);

    // Injected airborne danmaku keeps high-visibility fontsize=36, bright RGB color, valid 8-char hex midHash, fields 20/21
    const injected0 = decodeFields(outElems[origCount]!.bytes!);
    expect(getLastVarint(injected0, 4)).toBe(36n);
    expect(getLastVarint(injected0, 5)).toBe(0x00ff66n);
    expect(getLastString(injected0, 6)).toBe('b5b00000');
    expect(getLastString(injected0, 6)).toMatch(/^[0-9a-f]{8}$/);
    expect(getLastString(injected0, 7)).toBe('【🪂空降 ▸ 🟢赞助广告】点此跳至 01:00 ⏩');
    expect(getLastString(injected0, 10)).toBe('airborne:60000');
    expect(getLastVarint(injected0, 13)).toBe(1048576n);
    expect(getLastString(injected0, 20)).toBe('0');
    expect(getLastString(injected0, 21)).toBe('0');

    // Idempotency check via zero-alloc scanner
    const secondPass = injectDmSegMobile(res.payload, segments, 1, oid.toString(), 1751600000);
    expect(secondPass.changed).toBe(false);
  });

  it('decodes DmSegMobileReq pull_mode=1 (ps/pe seek range pull) and injects only within the requested [ps, pe) window', () => {
    const seekReq = wrapGrpcFrame(
      encodeFields([
        makeVarintField(1, 114782732553975n), // pid (aid)
        makeVarintField(2, 30808542485n), // oid (cid)
        makeVarintField(3, 1n), // type = 1
        makeVarintField(4, 0n), // segment_index omitted / 0 during seek range pull
        makeVarintField(6, 40000n), // ps = 40s
        makeVarintField(7, 120000n), // pe = 120s
        makeVarintField(8, 1n), // pull_mode = 1
      ]),
      0
    );

    const decoded = decodeDmSegMobileReq(seekReq);
    expect(decoded).toEqual({
      aid: 114782732553975n,
      cid: 30808542485n,
      segmentIndex: 1,
      windowStartMs: 40000,
      windowEndMs: 120000,
    });

    const baseReply = encodeFields([
      buildRealisticDanmakuElem(1, 30808542485n, 50000, '跳转后弹幕1'),
      buildRealisticDanmakuElem(2, 30808542485n, 95000, '跳转后弹幕2'),
    ]);

    const segments = [
      { start: 10, end: 25, category: 'intro', videoDuration: 240 }, // outside [40000, 120000)
      { start: 30, end: 50, category: 'sponsor', videoDuration: 240 }, // reminders: 30s (out), 36s (out), 42s (IN!)
      { start: 90, end: 110, category: 'selfpromo', videoDuration: 240 }, // reminders: 90s, 96s, 102s (ALL IN!)
    ];

    const res = injectDmSegMobile(baseReply, segments, 1, '30808542485', 1751600000, {
      windowStartMs: 40000,
      windowEndMs: 120000,
    });
    expect(res.changed).toBe(true);
    const outElems = decodeFields(res.payload).filter((f) => f.fieldNumber === 1);
    expect(outElems).toHaveLength(2 + 4);
    const injectedProgress = outElems
      .slice(2)
      .map((f) => Number(getLastVarint(decodeFields(f.bytes!), 2)));
    expect(injectedProgress).toEqual([42000, 90000, 96000, 102000]);
  });

  it('safely refuses to mutate malformed/truncated DmSegMobileReply bytes', () => {
    const truncated = new Uint8Array([0x0a, 0x50, 0x08, 0x01]); // claims 80 bytes, only 2 present
    const scan = scanDmSegMobileWire(truncated);
    expect(scan.valid).toBe(false);

    const res = injectDmSegMobile(
      truncated,
      [{ start: 10, end: 25, category: 'sponsor' }],
      1,
      '12345',
      1751600000
    );
    expect(res.changed).toBe(false);
    expect(res.payload).toBe(truncated);
  });

  it('guards httpGet with a JS timeout deadline and caches BSB network/5xx failures for 30s so DmSegMobile never hangs or loses danmaku', async () => {
    const backing: Record<string, string> = Object.create(null);
    const prevStore = globalThis.$persistentStore;
    const prevHttp = globalThis.$httpClient;
    const logger = createLogger('off');

    globalThis.$persistentStore = {
      read: (k: string) => (Object.prototype.hasOwnProperty.call(backing, k) ? backing[k] : null),
      write: (v: string | null | undefined, k?: string) => {
        if (!k) return false;
        if (v === null || v === undefined) {
          delete backing[k];
          return true;
        }
        backing[k] = String(v);
        return true;
      },
    };

    try {
      // 1) Hung $httpClient that never calls callback MUST settle via JS setTimeout guard
      globalThis.$httpClient = {
        get: () => {
          // Intentionally never invoke callback to simulate DNS/TLS stall in Loon
        },
      };
      const t0 = performance.now();
      const timedOut = await httpGet('https://bsb.mugendaimewtype.com/api/skipSegments', {}, 80);
      const dt = performance.now() - t0;
      expect(timedOut.error).toContain('timed out');
      expect(dt).toBeLessThan(400);

      // 2) BSB 502 error in http-request triggers 30s error cooldown -> http-response does NOT re-stall!
      let fetchCalls = 0;
      globalThis.$httpClient = {
        get: (_opts, cb) => {
          fetchCalls += 1;
          cb(null, { status: 502, headers: {} }, 'Bad Gateway');
        },
      };
      const dmReq = wrapGrpcFrame(
        encodeFields([
          makeVarintField(1, 114782732553975n),
          makeVarintField(2, 30808542485n),
          makeVarintField(3, 1n),
          makeVarintField(4, 1n),
        ]),
        0
      );
      const dmReply = encodeFields([
        buildRealisticDanmakuElem(1, 30808542485n, 15000, '原始弹幕绝不丢失'),
      ]);
      const now = 2_000_000;
      const traceHeaders = { 'x-bili-trace-id': 'trace-bsb-502-cooldown-1' };

      await handleSponsorBlockRequest(
        'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        dmReq,
        DEFAULT_CONFIG,
        logger,
        traceHeaders,
        now
      );
      expect(fetchCalls).toBe(1);

      const respRes = await handleSponsorBlockResponse(
        'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        undefined,
        dmReply,
        DEFAULT_CONFIG,
        logger,
        traceHeaders,
        now + 500
      );
      // Cooldown hit: 0 extra HTTP calls in http-response, and original dmReply preserved 100% intact!
      expect(fetchCalls).toBe(1);
      expect(respRes.changed).toBe(false);
      expect(respRes.payload).toEqual(dmReply);

      // After 31s cooldown expires, client retries automatically and succeeds
      globalThis.$httpClient = {
        get: (_opts, cb) => {
          fetchCalls += 1;
          cb(
            null,
            { status: 200, headers: {} },
            JSON.stringify([
              { actionType: 'skip', category: 'sponsor', segment: [30, 50], cid: '30808542485' },
            ])
          );
        },
      };
      const recovered = await fetchSegmentsForVideo(
        DEFAULT_CONFIG,
        'BV1Yo3sz6EbG',
        '30808542485',
        logger,
        now + 31_000
      );
      expect(fetchCalls).toBe(2);
      expect(recovered).toHaveLength(1);
    } finally {
      globalThis.$persistentStore = prevStore;
      globalThis.$httpClient = prevHttp;
    }
  });
});
