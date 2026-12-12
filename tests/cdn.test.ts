import { describe, expect, it } from 'vitest';
import {
  classifyCdnHost,
  classifyStreamUrl,
  findSampleUposUrlFromGrpc,
  findSampleUposUrlFromJson,
  isHostSwappableUposUrl,
  optimizePlayUrlJson,
  optimizePlayViewGrpcPayload,
  optimizeUrlList,
  parseStreamUrl,
  swapUposHost,
} from '../src/cdn/optimizer.js';
import {
  CDN_CACHE_STORE_KEY,
  CDN_FAIL_COOLDOWN_MS,
  CDN_PREFERENCE_HOSTS,
  readCdnCache,
  resolvePreferredCdnHosts,
} from '../src/cdn/probe.js';
import { createLogger, DEFAULT_CONFIG, parseArguments } from '../src/loon/runtime.js';
import {
  decodeFields,
  encodeFields,
  getLastBytes,
  getLastString,
  makeBytesField,
  makeMessageField,
  makeStringField,
  makeVarintField,
} from '../src/proto/wire.js';

const SAMPLE_UPOS_HW =
  'https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os';
const SAMPLE_UPOS_COS =
  'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=cosbv&upsig=sig456&uparams=e,os';
const SAMPLE_MCDN =
  'https://xy111x222x33x44xy.mcdn.bilivideo.cn:4483/v1/resource/30808542485-1-100047.m4s?os=mcdn&sign=xyz';
const SAMPLE_PCDN_SZBDYD =
  'https://edge01.szbdyd.com/v1/resource/30808542485-1-100047.m4s?os=pcdn&sign=pqr';
const SAMPLE_PCDN_IP = 'http://183.60.10.22:8080/v1/resource/30808542485-1-100047.m4s?sign=ip1';
const SAMPLE_BCACHE =
  'https://cn-gdgz-cu-01-01.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?os=bcache&sign=bc1';

describe('Bilibili CDN host classification & signature-safe URL optimization', () => {
  it('classifies domestic/overseas UPOS mirrors, bcache, and PCDN/MCDN accurately', () => {
    expect(classifyCdnHost('upos-sz-mirrorali.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirrorcos.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirrorhw.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirror08c.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirrorbos.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirroraliov.bilivideo.com')).toBe('mirror_overseas');
    expect(classifyCdnHost('upos-hz-mirrorakam.akamaized.net')).toBe('mirror_overseas');
    expect(classifyCdnHost('cn-gdgz-cu-01-01.bilivideo.com')).toBe('bcache');
    expect(classifyCdnHost('xy111.mcdn.bilivideo.cn')).toBe('pcdn');
    expect(classifyCdnHost('node.szbdyd.com')).toBe('pcdn');
    expect(classifyCdnHost('edge-pcdn.example.com')).toBe('pcdn');
    expect(classifyCdnHost('183.60.10.22')).toBe('pcdn');
    expect(classifyStreamUrl(SAMPLE_MCDN)).toBe('pcdn');
    expect(classifyStreamUrl(SAMPLE_PCDN_SZBDYD)).toBe('pcdn');
    expect(classifyStreamUrl(SAMPLE_PCDN_IP)).toBe('pcdn');
    expect(classifyStreamUrl(SAMPLE_BCACHE)).toBe('bcache');
    expect(classifyStreamUrl(SAMPLE_UPOS_HW)).toBe('mirror_domestic');
    expect(parseStreamUrl('https://user@upos-sz-mirrorali.bilivideo.com/upgcxcode/a')).toBeNull();
  });

  it('strictly allows host swapping ONLY on verified UPOS /upgcxcode/ URLs and never on PCDN/MCDN/BCache', () => {
    expect(isHostSwappableUposUrl(SAMPLE_UPOS_HW)).toBe(true);
    expect(isHostSwappableUposUrl(SAMPLE_MCDN)).toBe(false);
    expect(isHostSwappableUposUrl(SAMPLE_PCDN_SZBDYD)).toBe(false);
    expect(isHostSwappableUposUrl(SAMPLE_PCDN_IP)).toBe(false);
    expect(isHostSwappableUposUrl(SAMPLE_BCACHE)).toBe(false);
    // Reject non-/upgcxcode/ path or os=mcdn even on a upos hostname
    expect(
      isHostSwappableUposUrl('https://upos-sz-mirrorali.bilivideo.com/v1/resource/foo.m4s?os=upos')
    ).toBe(false);
    expect(
      isHostSwappableUposUrl('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/a/b.m4s?os=mcdn')
    ).toBe(false);

    const swapped = swapUposHost(SAMPLE_UPOS_HW, 'upos-sz-mirrorali.bilivideo.com');
    expect(swapped).toBe(
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os'
    );
    expect(swapUposHost(SAMPLE_MCDN, 'upos-sz-mirrorali.bilivideo.com')).toBeNull();
    expect(swapUposHost(SAMPLE_PCDN_SZBDYD, 'upos-sz-mirrorali.bilivideo.com')).toBeNull();
    expect(swapUposHost(SAMPLE_BCACHE, 'upos-sz-mirrorali.bilivideo.com')).toBeNull();
    expect(swapUposHost(SAMPLE_UPOS_HW, 'evil.example.com')).toBeNull();
  });

  it('promotes preferred UPOS CDN while preserving original official and PCDN URLs as fallbacks', () => {
    // Base is PCDN, backups include BCache + official UPOS HW
    const res = optimizeUrlList(SAMPLE_MCDN, [SAMPLE_PCDN_SZBDYD, SAMPLE_BCACHE, SAMPLE_UPOS_HW], {
      preferredHosts: ['upos-sz-mirrorali.bilivideo.com', 'upos-sz-mirrorcos.bilivideo.com'],
    });
    expect(res.changed).toBe(true);
    expect(res.baseUrl).toBe(
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os'
    );
    // Backups contain 2nd preferred UPOS, original UPOS HW, BCache, and original MCDN/PCDN at the tail!
    expect(res.backupUrls).toEqual([
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os',
      SAMPLE_UPOS_HW,
      SAMPLE_BCACHE,
      SAMPLE_MCDN,
      SAMPLE_PCDN_SZBDYD,
    ]);
  });

  it('NEVER fabricates a UPOS URL when stream has only MCDN/PCDN/BCache, only safely reorders by tier', () => {
    const res = optimizeUrlList(SAMPLE_MCDN, [SAMPLE_PCDN_SZBDYD, SAMPLE_BCACHE], {
      preferredHosts: ['upos-sz-mirrorali.bilivideo.com'],
    });
    expect(res.changed).toBe(true);
    // BCache promoted over MCDN/PCDN, zero fabricated upos URLs
    expect(res.baseUrl).toBe(SAMPLE_BCACHE);
    expect(res.backupUrls).toEqual([SAMPLE_MCDN, SAMPLE_PCDN_SZBDYD]);
    expect([res.baseUrl, ...res.backupUrls].some((u) => u.includes('upos-sz-mirrorali'))).toBe(false);
  });

  it('optimizes gRPC PlayViewUnite/PlayView VodInfo across DashVideo, SegmentVideo, MultiDashVideo, DashAudio, Dolby, and LossLess while preserving unknown fields', () => {
    const dashVideo = makeMessageField(2, [
      makeStringField(1, SAMPLE_MCDN),
      makeStringField(2, SAMPLE_UPOS_HW),
      makeVarintField(3, 4000000),
      makeBytesField(777, new Uint8Array([0xaa, 0xbb])),
    ]);
    const segmentVideo = makeMessageField(3, [
      makeMessageField(1, [
        makeVarintField(1, 1),
        makeStringField(4, SAMPLE_PCDN_SZBDYD),
        makeStringField(5, SAMPLE_UPOS_COS),
      ]),
    ]);
    const multiDashVideo = makeMessageField(4, [
      makeMessageField(1, [makeStringField(1, SAMPLE_BCACHE), makeStringField(2, SAMPLE_UPOS_HW)]),
    ]);
    const dashAudio = makeMessageField(6, [
      makeVarintField(1, 30280),
      makeStringField(2, SAMPLE_MCDN),
      makeStringField(3, SAMPLE_UPOS_COS),
    ]);
    const dolby = makeMessageField(7, [
      makeVarintField(1, 2),
      makeMessageField(2, [
        makeVarintField(1, 30250),
        makeStringField(2, SAMPLE_PCDN_IP),
        makeStringField(3, SAMPLE_UPOS_HW),
      ]),
    ]);
    const lossLess = makeMessageField(9, [
      makeVarintField(1, 1),
      makeMessageField(2, [
        makeVarintField(1, 30251),
        makeStringField(2, SAMPLE_MCDN),
        makeStringField(3, SAMPLE_UPOS_HW),
      ]),
    ]);

    const vodInfo = makeMessageField(1, [
      makeVarintField(1, 80),
      makeMessageField(5, [dashVideo]),
      makeMessageField(5, [segmentVideo]),
      makeMessageField(5, [multiDashVideo]),
      dashAudio,
      dolby,
      lossLess,
      makeBytesField(888, new Uint8Array([0xde, 0xad])),
    ]);
    const replyPayload = encodeFields([vodInfo, makeBytesField(999, new Uint8Array([0xca, 0xfe]))]);

    expect(findSampleUposUrlFromGrpc(replyPayload)).toBe(SAMPLE_UPOS_COS);

    const opt = optimizePlayViewGrpcPayload(replyPayload, {
      preferredHosts: ['upos-sz-mirrorali.bilivideo.com'],
    });
    expect(opt.changed).toBe(true);

    const outRoot = decodeFields(opt.payload);
    expect(getLastBytes(outRoot, 999)).toEqual(new Uint8Array([0xca, 0xfe]));
    const outVod = decodeFields(getLastBytes(outRoot, 1)!);
    expect(getLastBytes(outVod, 888)).toEqual(new Uint8Array([0xde, 0xad]));

    const streams = outVod.filter((f) => f.fieldNumber === 5).map((f) => decodeFields(f.bytes!));
    // 1) DashVideo
    const outDv = decodeFields(getLastBytes(streams[0]!, 2)!);
    expect(getLastString(outDv, 1)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    expect(getLastBytes(outDv, 777)).toEqual(new Uint8Array([0xaa, 0xbb]));
    const dvBackups = outDv.filter((f) => f.fieldNumber === 2).map((f) => getLastString([f], 2));
    expect(dvBackups).toEqual([SAMPLE_UPOS_HW, SAMPLE_MCDN]);

    // 2) SegmentVideo -> ResponseUrl
    const outRespUrl = decodeFields(getLastBytes(decodeFields(getLastBytes(streams[1]!, 3)!), 1)!);
    expect(getLastString(outRespUrl, 4)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');

    // 3) MultiDashVideo
    const outMultiDv = decodeFields(getLastBytes(decodeFields(getLastBytes(streams[2]!, 4)!), 1)!);
    expect(getLastString(outMultiDv, 1)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');

    // 4) DashAudio
    const outAudio = decodeFields(getLastBytes(outVod, 6)!);
    expect(getLastString(outAudio, 2)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');

    // 5) Dolby & LossLess
    const outDolbyAudio = decodeFields(getLastBytes(decodeFields(getLastBytes(outVod, 7)!), 2)!);
    expect(getLastString(outDolbyAudio, 2)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    const outFlacAudio = decodeFields(getLastBytes(decodeFields(getLastBytes(outVod, 9)!), 2)!);
    expect(getLastString(outFlacAudio, 2)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
  });

  it('optimizes JSON playurl (UGC data.dash/durl and PGC result.video_info) preserving field naming', () => {
    const json: Record<string, unknown> = {
      code: 0,
      data: {
        dash: {
          video: [
            {
              id: 80,
              baseUrl: SAMPLE_MCDN,
              base_url: SAMPLE_MCDN,
              backupUrl: [SAMPLE_UPOS_HW],
              backup_url: [SAMPLE_UPOS_HW],
            },
          ],
          audio: [{ id: 30280, base_url: SAMPLE_PCDN_SZBDYD, backup_url: [SAMPLE_UPOS_COS] }],
          dolby: { audio: [{ id: 30250, base_url: SAMPLE_MCDN, backup_url: [SAMPLE_UPOS_HW] }] },
          flac: { audio: { id: 30251, base_url: SAMPLE_BCACHE, backup_url: [SAMPLE_UPOS_HW] } },
        },
        durl: [{ order: 1, url: SAMPLE_MCDN, backup_url: [SAMPLE_UPOS_HW] }],
      },
    };

    expect(findSampleUposUrlFromJson(json)).toBe(SAMPLE_UPOS_HW);
    const changed = optimizePlayUrlJson(json, {
      preferredHosts: ['upos-sz-mirrorali.bilivideo.com'],
    });
    expect(changed).toBe(true);

    const data = json.data as Record<string, unknown>;
    const dash = data.dash as Record<string, unknown>;
    const v0 = (dash.video as Array<Record<string, unknown>>)[0]!;
    expect(v0.baseUrl).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    expect(v0.base_url).toBe(v0.baseUrl);
    expect(v0.backupUrl).toEqual([SAMPLE_UPOS_HW, SAMPLE_MCDN]);
    expect(v0.backup_url).toEqual([SAMPLE_UPOS_HW, SAMPLE_MCDN]);

    const durl0 = (data.durl as Array<Record<string, unknown>>)[0]!;
    expect(durl0.url).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    expect(durl0.backup_url).toEqual([SAMPLE_UPOS_HW, SAMPLE_MCDN]);
  });
});

describe('Bilibili CDN auto-probe, persistent cache, TTL, cooldown & manual override', () => {
  it('concurrently probes candidate mirrors, picks lowest-latency HTTP 206 winner, caches to $persistentStore, and respects cooldown', async () => {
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
      // 1) Manual preference makes 0 HTTP calls
      let calls = 0;
      globalThis.$httpClient = {
        get: (_opts, cb) => {
          calls += 1;
          cb(null, { status: 206, headers: {} }, '');
        },
      };
      const manual = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: true, cdnPreference: 'cos' },
        logger
      );
      expect(manual).toEqual([...CDN_PREFERENCE_HOSTS.cos]);
      expect(calls).toBe(0);

      // 2) Disabled flag makes 0 HTTP calls
      const disabled = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: false },
        logger
      );
      expect(disabled).toEqual([]);
      expect(calls).toBe(0);

      // 3) Auto mode with real sampleUposUrl: rejects 403/500, picks fastest 206 node
      const delays: Record<string, { status: number; delayMs: number }> = {
        'upos-sz-mirrorali.bilivideo.com': { status: 206, delayMs: 45 },
        'upos-sz-mirrorcos.bilivideo.com': { status: 206, delayMs: 12 }, // fastest!
        'upos-sz-mirrorhw.bilivideo.com': { status: 403, delayMs: 5 }, // fast but 403 -> rejected!
        'upos-sz-mirrorbos.bilivideo.com': { status: 502, delayMs: 5 }, // 502 -> rejected!
      };
      const probedUrls: string[] = [];
      globalThis.$httpClient = {
        get: (opts, cb) => {
          const url = typeof opts === 'string' ? opts : opts.url;
          probedUrls.push(url);
          const host = parseStreamUrl(url)?.host ?? '';
          const spec = delays[host] ?? { status: 500, delayMs: 10 };
          setTimeout(() => cb(null, { status: spec.status, headers: {} }, ''), spec.delayMs);
        },
      };

      const t0 = 1_000_000;
      const ranked = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtlMinutes: 30 },
        logger,
        {
          sampleUposUrl: SAMPLE_UPOS_HW,
          candidates: Object.keys(delays),
          now: t0,
        }
      );
      expect(ranked).toEqual([
        'upos-sz-mirrorcos.bilivideo.com',
        'upos-sz-mirrorali.bilivideo.com',
      ]);
      expect(probedUrls).toHaveLength(4);
      expect(backing[CDN_CACHE_STORE_KEY]).toBeDefined();

      // 4) Cache hit within 30m TTL makes 0 additional HTTP calls
      probedUrls.length = 0;
      const cachedRes = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtlMinutes: 30 },
        logger,
        {
          sampleUposUrl: SAMPLE_UPOS_HW,
          candidates: Object.keys(delays),
          now: t0 + 10 * 60 * 1000,
        }
      );
      expect(cachedRes).toEqual(ranked);
      expect(probedUrls).toHaveLength(0);

      // 5) After TTL expires + all probes fail -> enters 2-minute failure cooldown (no repeated blocking!)
      globalThis.$httpClient = {
        get: (opts, cb) => {
          const url = typeof opts === 'string' ? opts : opts.url;
          probedUrls.push(url);
          cb('network unreachable', { status: 0, headers: {} }, '');
        },
      };
      const tExpired = t0 + 31 * 60 * 1000;
      const failedRes = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtlMinutes: 30 },
        logger,
        {
          sampleUposUrl: SAMPLE_UPOS_HW,
          candidates: ['upos-sz-mirrorali.bilivideo.com', 'upos-sz-mirrorcos.bilivideo.com'],
          now: tExpired,
        }
      );
      expect(failedRes).toEqual([]);
      expect(probedUrls).toHaveLength(2);
      const lookup = readCdnCache(30 * 60 * 1000, tExpired + 1000);
      expect(lookup.inCooldown).toBe(true);

      // During cooldown: 0 HTTP calls!
      probedUrls.length = 0;
      const duringCooldown = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtlMinutes: 30 },
        logger,
        {
          candidates: ['upos-sz-mirrorali.bilivideo.com'],
          now: tExpired + CDN_FAIL_COOLDOWN_MS - 1000,
        }
      );
      expect(duringCooldown).toEqual([]);
      expect(probedUrls).toHaveLength(0);

      // After cooldown expires: root probe accepting HTTP 959 succeeds!
      globalThis.$httpClient = {
        get: (opts, cb) => {
          const url = typeof opts === 'string' ? opts : opts.url;
          probedUrls.push(url);
          cb(null, { status: 959, headers: {} }, '');
        },
      };
      const recovered = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtlMinutes: 30 },
        logger,
        {
          candidates: ['upos-sz-mirrorali.bilivideo.com'],
          now: tExpired + CDN_FAIL_COOLDOWN_MS + 1000,
        }
      );
      expect(recovered).toEqual(['upos-sz-mirrorali.bilivideo.com']);
      expect(probedUrls).toEqual(['https://upos-sz-mirrorali.bilivideo.com/']);

      // 6) Argument parsing for new CDN options
      const parsedArgs = parseArguments({
        enableCdnOptimize: false,
        cdnPreference: 'hw',
        cdnCacheTtl: '60',
      });
      expect(parsedArgs.enableCdnOptimize).toBe(false);
      expect(parsedArgs.cdnPreference).toBe('hw');
      expect(parsedArgs.cdnCacheTtlMinutes).toBe(60);
    } finally {
      globalThis.$persistentStore = prevStore;
      globalThis.$httpClient = prevHttp;
    }
  });
});
