import { describe, expect, it } from 'vitest';
import {
  classifyCdnHost,
  classifyStreamUrl,
  findSampleUposUrlFromGrpc,
  findSampleUposUrlFromJson,
  isHostSwappableUposUrl,
  isPcdnHost,
  isRedirectToP2pUposHost,
  isValidTargetUposHost,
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
  DEFAULT_AUTO_CDN_CANDIDATES,
  readCdnCache,
  resolvePreferredCdnHosts,
} from '../src/cdn/probe.js';
import {
  createLogger,
  DEFAULT_CONFIG,
  normalizeHttpStatus,
  parseArguments,
} from '../src/loon/runtime.js';
import {
  decodeFields,
  encodeFields,
  getLastBytes,
  getLastFixed32,
  getLastString,
  getLastVarint,
  makeBytesField,
  makeFixed32Field,
  makeMessageField,
  makeStringField,
  makeVarintField,
  WIRE_TYPE_BYTES,
  WIRE_TYPE_FIXED32,
  WIRE_TYPE_VARINT,
} from '../src/proto/wire.js';

const SAMPLE_UPOS_HW =
  'https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os';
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
    expect(classifyCdnHost('upos-sz-mirrorhwb.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirror08c.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirror08h.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirrorbos.bilivideo.com')).toBe('mirror_domestic');
    expect(classifyCdnHost('upos-sz-mirroraliov.bilivideo.com')).toBe('mirror_overseas');
    expect(classifyCdnHost('upos-hz-mirrorakam.akamaized.net')).toBe('mirror_overseas');
    expect(classifyCdnHost('cn-gdgz-cu-01-01.bilivideo.com')).toBe('bcache');
    expect(classifyCdnHost('xy111.mcdn.bilivideo.cn')).toBe('pcdn');
    expect(classifyCdnHost('xy222.mcdn.bilivideo.net')).toBe('pcdn');
    expect(classifyCdnHost('node.szbdyd.com')).toBe('pcdn');
    expect(classifyCdnHost('edge-pcdn.example.com')).toBe('pcdn');
    expect(classifyCdnHost('183.60.10.22')).toBe('pcdn');
    // Upstream-synced P2P / PCDN domains, 302 subdomains, mirror14b, and 302-to-P2P mirrorhw/hwo1
    expect(classifyCdnHost('upos-sz-302ppio.bilivideo.com')).toBe('pcdn');
    expect(classifyCdnHost('upos-sz-302kodo.bilivideo.com')).toBe('pcdn');
    expect(classifyCdnHost('upos-hz-302edge.bilivideo.com')).toBe('pcdn');
    expect(classifyCdnHost('302edge.bilivideo.com')).toBe('pcdn');
    expect(classifyCdnHost('upos-sz-302.bilivideo.cn')).toBe('pcdn');
    // Numbered official BCache nodes containing '302' and non-bilivideo domains MUST NOT false-match!
    expect(isPcdnHost('cn-gdgz-cu-01-0302.bilivideo.com')).toBe(false);
    expect(classifyCdnHost('cn-gdgz-cu-01-0302.bilivideo.com')).toBe('bcache');
    expect(isPcdnHost('cn-sh-ct-0302.bilivideo.com')).toBe(false);
    expect(classifyCdnHost('cn-sh-ct-0302.bilivideo.com')).toBe('bcache');
    expect(isPcdnHost('cdn302.example.com')).toBe(false);
    expect(classifyCdnHost('cdn302.example.com')).toBe('other');
    expect(classifyCdnHost('node1.nexusedgeio.com')).toBe('pcdn');
    expect(classifyCdnHost('node2.ahdohpiechei.com')).toBe('pcdn');
    expect(classifyCdnHost('cdn.mountaintoys.cn')).toBe('pcdn');
    expect(classifyCdnHost('edge.bvmlt.top')).toBe('pcdn');
    expect(classifyCdnHost('zz12.yirujs.com')).toBe('pcdn');
    expect(classifyCdnHost('yirujs.com')).toBe('pcdn');
    expect(classifyCdnHost('upos-sz-mirror14b.bilivideo.com')).toBe('pcdn');
    expect(classifyCdnHost('upos-sz-mirrorhw.bilivideo.com')).toBe('pcdn');
    expect(classifyCdnHost('upos-sz-mirrorhwo1.bilivideo.com')).toBe('pcdn');
    expect(isPcdnHost('notyirujs.com')).toBe(false);
    expect(isRedirectToP2pUposHost('upos-sz-mirrorhw.bilivideo.com')).toBe(true);
    expect(isRedirectToP2pUposHost('upos-sz-mirrorhwo1.bilivideo.com')).toBe(true);
    expect(
      classifyStreamUrl(
        'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/a/b.m4s?os=302ppio&upsig=s1'
      )
    ).toBe('pcdn');
    expect(
      classifyStreamUrl(
        'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/a/b.m4s?os=302kodo&upsig=s1'
      )
    ).toBe('pcdn');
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
    expect(
      isHostSwappableUposUrl('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/a/b.m4s?os=302ppio')
    ).toBe(false);
    expect(
      isHostSwappableUposUrl('https://upos-sz-mirror14b.bilivideo.com/upgcxcode/a/b.m4s?os=upos')
    ).toBe(false);
    expect(
      isHostSwappableUposUrl('https://upos-sz-302ppio.bilivideo.com/upgcxcode/a/b.m4s?os=upos')
    ).toBe(false);
    // Akamai hosts must NEVER be used as cross-signature swap targets (HTTP 403), nor 302-to-P2P or PCDN hosts
    expect(isValidTargetUposHost('upos-hz-mirrorakam.akamaized.net')).toBe(false);
    expect(isValidTargetUposHost('upos-sz-mirrorhw.bilivideo.com')).toBe(false);
    expect(isValidTargetUposHost('upos-sz-mirrorhwo1.bilivideo.com')).toBe(false);
    expect(isValidTargetUposHost('upos-sz-mirror14b.bilivideo.com')).toBe(false);
    expect(isValidTargetUposHost('upos-sz-302ppio.bilivideo.com')).toBe(false);
    expect(isValidTargetUposHost('upos-sz-mirroraliov.bilivideo.com')).toBe(true);
    expect(isValidTargetUposHost('upos-sz-mirrorcosov.bilivideo.com')).toBe(true);
    expect(isValidTargetUposHost('upos-sz-mirrorhwb.bilivideo.com')).toBe(true);
    expect(swapUposHost(SAMPLE_UPOS_HW, 'upos-hz-mirrorakam.akamaized.net')).toBeNull();
    expect(swapUposHost(SAMPLE_UPOS_HW, 'upos-sz-mirrorhw.bilivideo.com')).toBeNull();
    expect(swapUposHost(SAMPLE_UPOS_HW, 'upos-sz-mirror14b.bilivideo.com')).toBeNull();

    // A stream originally served on mirrorhw (302-to-P2P) can still be rescued onto a clean UPOS mirror!
    const mirrorHwSource =
      'https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os';
    expect(isHostSwappableUposUrl(mirrorHwSource)).toBe(true);
    expect(swapUposHost(mirrorHwSource, 'upos-sz-mirrorhwb.bilivideo.com')).toBe(SAMPLE_UPOS_HW);

    // Default auto candidates and manual preferences exclude mirrorhw / mirrorhwo1 / mirror14b / Akamai
    expect(DEFAULT_AUTO_CDN_CANDIDATES).not.toContain('upos-sz-mirrorhw.bilivideo.com');
    expect(DEFAULT_AUTO_CDN_CANDIDATES).not.toContain('upos-sz-mirrorhwo1.bilivideo.com');
    for (const h of DEFAULT_AUTO_CDN_CANDIDATES) {
      expect(isValidTargetUposHost(h)).toBe(true);
    }
    for (const hosts of Object.values(CDN_PREFERENCE_HOSTS)) {
      expect(hosts).not.toContain('upos-sz-mirrorhw.bilivideo.com');
      expect(hosts).not.toContain('upos-sz-mirrorhwo1.bilivideo.com');
      for (const h of hosts) {
        expect(isValidTargetUposHost(h)).toBe(true);
      }
    }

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

  it('P2-1 regression: merges split singular protobuf submessages (DashVideo, VodInfo, LossLessItem.audio) before optimizing so original base_url is never overwritten', () => {
    const cosA =
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/11/22/10001/videoA.m4s?e=aaa&os=cosbv&upsig=sigA';
    const hwB =
      'https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/11/22/10001/videoB.m4s?e=bbb&os=hwbv&upsig=sigB';
    const flacCos =
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/11/22/10001/flacA.m4s?e=ccc&os=cosbv&upsig=sigC';
    const flacHw =
      'https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/11/22/10001/flacB.m4s?e=ddd&os=hwbv&upsig=sigD';

    // Split singular DashVideo inside one Stream: part 1 has ONLY cos base_url A, part 2 has ONLY hw backup_url B.
    // Also split singular VodInfo (field 1) and split singular LossLessItem (field 9) + audio (field 2).
    const vodPart1 = makeMessageField(1, [
      makeMessageField(5, [
        makeMessageField(2, [makeStringField(1, cosA), makeVarintField(777, 101n)]),
        makeMessageField(2, [makeStringField(2, hwB), makeVarintField(778, 202n)]),
      ]),
      makeMessageField(9, [
        makeVarintField(1, 1),
        makeMessageField(2, [makeStringField(2, flacCos)]),
      ]),
    ]);
    const vodPart2 = makeMessageField(1, [
      makeMessageField(9, [
        makeMessageField(2, [makeStringField(3, flacHw)]),
      ]),
      makeBytesField(888, new Uint8Array([0x12, 0x34])),
    ]);
    const replyPayload = encodeFields([vodPart1, vodPart2]);

    // Case 1: prefer cos (single preferred host) -> cosA is already optimal, must NOT be overwritten by cos(hwB)!
    const optCos = optimizePlayViewGrpcPayload(replyPayload, {
      preferredHosts: ['upos-sz-mirrorcos.bilivideo.com'],
    });
    expect(optCos.changed).toBe(false);

    // Case 2: prefer cos + cosb (manual 'cos' preference) -> cosA stays primary base_url, cosb(cosA) & hwB in backup_url!
    const optCosList = optimizePlayViewGrpcPayload(replyPayload, {
      preferredHosts: ['upos-sz-mirrorcos.bilivideo.com', 'upos-sz-mirrorcosb.bilivideo.com'],
    });
    expect(optCosList.changed).toBe(true);
    const outRoot = decodeFields(optCosList.payload);
    expect(outRoot.filter((f) => f.fieldNumber === 1)).toHaveLength(1);
    const outVod = decodeFields(getLastBytes(outRoot, 1)!);
    expect(getLastBytes(outVod, 888)).toEqual(new Uint8Array([0x12, 0x34]));

    const outStream = decodeFields(getLastBytes(outVod, 5)!);
    expect(outStream.filter((f) => f.fieldNumber === 2)).toHaveLength(1);
    const outDv = decodeFields(getLastBytes(outStream, 2)!);
    expect(getLastString(outDv, 1)).toBe(cosA); // Original cosA preserved as primary, NOT replaced with cos(hwB)!
    expect(getLastVarint(outDv, 777)).toBe(101n);
    expect(getLastVarint(outDv, 778)).toBe(202n);
    const dvBackups = outDv
      .filter((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_BYTES)
      .map((f) => getLastString([f], 2));
    expect(dvBackups).toEqual([
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/11/22/10001/videoA.m4s?e=aaa&os=cosbv&upsig=sigA',
      hwB,
    ]);

    const outFlac = decodeFields(getLastBytes(outVod, 9)!);
    expect(outFlac.filter((f) => f.fieldNumber === 2)).toHaveLength(1);
    const outFlacAudio = decodeFields(getLastBytes(outFlac, 2)!);
    expect(getLastString(outFlacAudio, 2)).toBe(flacCos);
    const flacBackups = outFlacAudio
      .filter((f) => f.fieldNumber === 3 && f.wireType === WIRE_TYPE_BYTES)
      .map((f) => getLastString([f], 3));
    expect(flacBackups).toEqual([
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/11/22/10001/flacA.m4s?e=ccc&os=cosbv&upsig=sigC',
      flacHw,
    ]);
  });

  it('P2-2 regression: merges distinct JSON primary aliases (baseUrl/base_url/url) and both backupUrl/backup_url without losing any address', () => {
    // Subcase A: backupUrl=[M] + backup_url=[B]
    const jsonA: Record<string, unknown> = {
      code: 0,
      data: {
        dash: {
          video: [
            {
              id: 80,
              baseUrl: SAMPLE_MCDN,
              base_url: SAMPLE_PCDN_SZBDYD,
              backupUrl: [SAMPLE_BCACHE],
              backup_url: [SAMPLE_UPOS_HW],
            },
          ],
          // Subcase B: empty backupUrl=[] alongside non-empty backup_url=[UPOS_COS]
          audio: [
            {
              id: 30280,
              baseUrl: SAMPLE_MCDN,
              backupUrl: [],
              backup_url: [SAMPLE_UPOS_COS],
            },
          ],
        },
        // Subcase C: url + base_url + both backup aliases
        durl: [
          {
            order: 1,
            url: SAMPLE_MCDN,
            base_url: SAMPLE_UPOS_HW,
            backupUrl: [SAMPLE_PCDN_SZBDYD],
            backup_url: [SAMPLE_UPOS_COS],
          },
        ],
      },
    };

    const changed = optimizePlayUrlJson(jsonA, {
      preferredHosts: ['upos-sz-mirrorali.bilivideo.com'],
    });
    expect(changed).toBe(true);

    const data = jsonA.data as Record<string, unknown>;
    const dash = data.dash as Record<string, unknown>;
    const v0 = (dash.video as Array<Record<string, unknown>>)[0]!;
    const expectedAliHw =
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os';
    expect(v0.baseUrl).toBe(expectedAliHw);
    expect(v0.base_url).toBe(expectedAliHw);
    // Every original URL (UPOS_HW, BCACHE, MCDN, PCDN_SZBDYD) survived in both backup aliases!
    expect(v0.backupUrl).toEqual([SAMPLE_UPOS_HW, SAMPLE_BCACHE, SAMPLE_MCDN, SAMPLE_PCDN_SZBDYD]);
    expect(v0.backup_url).toEqual([SAMPLE_UPOS_HW, SAMPLE_BCACHE, SAMPLE_MCDN, SAMPLE_PCDN_SZBDYD]);
    expect(v0.backupUrl).not.toBe(v0.backup_url);

    const a0 = (dash.audio as Array<Record<string, unknown>>)[0]!;
    expect(a0.baseUrl).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    expect(a0.backupUrl).toEqual([SAMPLE_UPOS_COS, SAMPLE_MCDN]);
    expect(a0.backup_url).toEqual([SAMPLE_UPOS_COS, SAMPLE_MCDN]);

    const d0 = (data.durl as Array<Record<string, unknown>>)[0]!;
    expect(d0.url).toBe(expectedAliHw);
    expect(d0.base_url).toBe(expectedAliHw);
    expect(d0.backupUrl).toEqual([SAMPLE_UPOS_HW, SAMPLE_UPOS_COS, SAMPLE_MCDN, SAMPLE_PCDN_SZBDYD]);
    expect(d0.backup_url).toEqual([SAMPLE_UPOS_HW, SAMPLE_UPOS_COS, SAMPLE_MCDN, SAMPLE_PCDN_SZBDYD]);
  });

  it('P2-3 regression: preserves unknown fields sharing field numbers with URL/message fields but having wireType !== 2', () => {
    const fixed32Bytes = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    // DashVideo with field 1 varint (08 47 -> value 71) and field 2 fixed32 (15 01 02 03 04)
    // alongside real field 1 (base_url, wt=2) and field 2 (backup_url, wt=2),
    // plus root field 1 varint (08 2a) and Stream field 2 varint (10 63)
    const dashVideoWithAlienWireTypes = makeMessageField(2, [
      makeVarintField(1, 0x47n), // wireType=0 on field 1!
      makeStringField(1, SAMPLE_MCDN), // wireType=2 on field 1
      makeFixed32Field(2, fixed32Bytes), // wireType=5 on field 2!
      makeStringField(2, SAMPLE_UPOS_HW), // wireType=2 on field 2
    ]);
    const payload = encodeFields([
      makeVarintField(1, 42n), // wireType=0 on root field 1!
      makeMessageField(1, [
        makeMessageField(5, [
          makeVarintField(2, 99n), // wireType=0 on Stream field 2!
          dashVideoWithAlienWireTypes,
        ]),
      ]),
    ]);

    const res = optimizePlayViewGrpcPayload(payload, {
      preferredHosts: ['upos-sz-mirrorali.bilivideo.com'],
    });
    expect(res.changed).toBe(true);

    const outRoot = decodeFields(res.payload);
    expect(getLastVarint(outRoot, 1)).toBe(42n);
    expect(outRoot.some((f) => f.fieldNumber === 1 && f.wireType === WIRE_TYPE_VARINT)).toBe(true);

    const outVod = decodeFields(getLastBytes(outRoot, 1)!);
    const outStream = decodeFields(getLastBytes(outVod, 5)!);
    expect(getLastVarint(outStream, 2)).toBe(99n);

    const outDv = decodeFields(getLastBytes(outStream, 2)!);
    // Alien wireType fields on field 1 (varint 0x47) and field 2 (fixed32 01 02 03 04) MUST survive byte-for-byte!
    expect(getLastVarint(outDv, 1)).toBe(0x47n);
    expect(getLastFixed32(outDv, 2)).toEqual(fixed32Bytes);
    expect(outDv.some((f) => f.fieldNumber === 1 && f.wireType === WIRE_TYPE_VARINT)).toBe(true);
    expect(outDv.some((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_FIXED32)).toBe(true);
    // And real URL fields (wt=2) were optimized cleanly
    expect(getLastString(outDv, 1)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    const backups = outDv
      .filter((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_BYTES)
      .map((f) => getLastString([f], 2));
    expect(backups).toEqual([SAMPLE_UPOS_HW, SAMPLE_MCDN]);
  });

  it('P2-4 regression: findSampleUposUrlFromGrpc samples SegmentVideo.ResponseUrl, MultiDashVideo, Dolby, and LossLess (not just DashVideo/DashAudio)', () => {
    // 1) SegmentVideo-only payload (no DashVideo, no DashAudio)
    const segOnly = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(3, [
            makeMessageField(1, [
              makeVarintField(1, 1),
              makeStringField(4, SAMPLE_MCDN),
              makeStringField(5, SAMPLE_UPOS_HW),
            ]),
          ]),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(segOnly)).toBe(SAMPLE_UPOS_HW);

    // 2) MultiDashVideo-only payload
    const multiOnly = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(4, [
            makeMessageField(1, [makeStringField(1, SAMPLE_UPOS_COS)]),
          ]),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(multiOnly)).toBe(SAMPLE_UPOS_COS);

    // 3) Dolby-only payload
    const dolbyOnly = encodeFields([
      makeMessageField(1, [
        makeMessageField(7, [
          makeMessageField(2, [
            makeVarintField(1, 30250),
            makeStringField(2, SAMPLE_MCDN),
            makeStringField(3, SAMPLE_UPOS_HW),
          ]),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(dolbyOnly)).toBe(SAMPLE_UPOS_HW);

    // 4) Split LossLess-only payload
    const flacOnly = encodeFields([
      makeMessageField(1, [
        makeMessageField(9, [makeMessageField(2, [makeStringField(2, SAMPLE_MCDN)])]),
        makeMessageField(9, [makeMessageField(2, [makeStringField(3, SAMPLE_UPOS_COS)])]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(flacOnly)).toBe(SAMPLE_UPOS_COS);

    // 5) Pure MCDN/PCDN payload with zero swappable UPOS URLs -> returns null (allows fallback to root probe)
    const mcdnOnly = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(3, [makeMessageField(1, [makeStringField(4, SAMPLE_MCDN)])]),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(mcdnOnly)).toBeNull();
  });

  it('P2-A regression: strictly honors Protobuf Stream oneof content state machine for interleaved 2->3->2, 3->2->3, and 2->3->2->2 (both optimization and sampling)', () => {
    const uposA =
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/10/10/100/streamA.m4s?e=a&os=alibv&upsig=sigA';
    const uposB =
      'https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/20/20/200/streamB.m4s?e=b&os=hwbv&upsig=sigB';
    const uposCosB =
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/20/20/200/streamB.m4s?e=b&os=hwbv&upsig=sigB';
    const uposS1 =
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/30/30/300/seg1.m4s?e=s1&os=alibv&upsig=sigS1';
    const uposS2 =
      'https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/40/40/400/seg2.m4s?e=s2&os=hwbv&upsig=sigS2';

    // Reference Protobuf oneof decoder for Stream (2=dash_video, 3=segment_video, 4=multi_dash_video)
    const decodeFinalStreamOneof = (streamBytes: Uint8Array) => {
      const sFields = decodeFields(streamBytes);
      let activeTag: number | null = null;
      let merged: ReturnType<typeof decodeFields> = [];
      for (const f of sFields) {
        if ((f.fieldNumber === 2 || f.fieldNumber === 3 || f.fieldNumber === 4) && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
          if (f.fieldNumber !== activeTag) {
            activeTag = f.fieldNumber;
            merged = f.bytes.length > 0 ? decodeFields(f.bytes) : [];
          } else if (f.bytes.length > 0) {
            merged.push(...decodeFields(f.bytes));
          }
        }
      }
      return { activeTag, merged, rawFields: sFields };
    };

    // Case 1a: 2(A) -> 3(empty) -> 2(B) with cdnPreference='cos'
    const interleaved232Empty = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(1, [makeVarintField(1, 80)]), // stream_info
          makeMessageField(2, [makeStringField(1, uposA)]), // superseded DashVideo(A)
          makeBytesField(3, new Uint8Array(0)), // empty SegmentVideo clears A!
          makeMessageField(2, [makeStringField(1, SAMPLE_MCDN), makeStringField(2, uposB)]), // live DashVideo(B)
          makeVarintField(2, 77n), // alien wireType=0 on tag 2 must survive
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(interleaved232Empty)).toBe(uposB);
    const opt232Empty = optimizePlayViewGrpcPayload(interleaved232Empty, {
      preferredHosts: ['upos-sz-mirrorcos.bilivideo.com'],
    });
    expect(opt232Empty.changed).toBe(true);
    const decoded232Empty = decodeFinalStreamOneof(
      getLastBytes(decodeFields(getLastBytes(decodeFields(opt232Empty.payload), 1)!), 5)!
    );
    expect(decoded232Empty.activeTag).toBe(2); // MUST stay DashVideo (NOT overwritten by empty SegmentVideo!)
    expect(getLastString(decoded232Empty.merged, 1)).toBe(uposCosB);
    const backups232 = decoded232Empty.merged
      .filter((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_BYTES)
      .map((f) => getLastString([f], 2));
    expect(backups232).toEqual([uposB, SAMPLE_MCDN]); // uposA MUST NOT leak into DashVideo(B)!
    expect(getLastVarint(decoded232Empty.rawFields, 2)).toBe(77n);

    // Case 1b: 2(A) -> 3(non-empty S1) -> 2(B)
    const interleaved232NonEmpty = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, uposA)]),
          makeMessageField(3, [makeMessageField(1, [makeStringField(4, uposS1)])]),
          makeMessageField(2, [makeStringField(1, SAMPLE_MCDN), makeStringField(2, uposB)]),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(interleaved232NonEmpty)).toBe(uposB);
    const opt232NonEmpty = optimizePlayViewGrpcPayload(interleaved232NonEmpty, {
      preferredHosts: ['upos-sz-mirrorcos.bilivideo.com'],
    });
    const decoded232NonEmpty = decodeFinalStreamOneof(
      getLastBytes(decodeFields(getLastBytes(decodeFields(opt232NonEmpty.payload), 1)!), 5)!
    );
    expect(decoded232NonEmpty.activeTag).toBe(2);
    expect(getLastString(decoded232NonEmpty.merged, 1)).toBe(uposCosB);

    // Case 2: 3(S1) -> 2(D1) -> 3(S2)
    const interleaved323 = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(3, [makeMessageField(1, [makeStringField(4, uposS1)])]),
          makeMessageField(2, [makeStringField(1, uposA)]),
          makeMessageField(3, [
            makeMessageField(1, [makeStringField(4, SAMPLE_MCDN), makeStringField(5, uposS2)]),
          ]),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(interleaved323)).toBe(uposS2);
    const opt323 = optimizePlayViewGrpcPayload(interleaved323, {
      preferredHosts: ['upos-sz-mirrorcos.bilivideo.com'],
    });
    expect(opt323.changed).toBe(true);
    const decoded323 = decodeFinalStreamOneof(
      getLastBytes(decodeFields(getLastBytes(decodeFields(opt323.payload), 1)!), 5)!
    );
    expect(decoded323.activeTag).toBe(3);
    const segEntries323 = decoded323.merged.filter((f) => f.fieldNumber === 1 && f.wireType === WIRE_TYPE_BYTES);
    expect(segEntries323).toHaveLength(1);
    const respUrl323 = decodeFields(segEntries323[0]!.bytes!);
    expect(getLastString(respUrl323, 4)).toBe(
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/40/40/400/seg2.m4s?e=s2&os=hwbv&upsig=sigS2'
    );

    // Case 3: 2(A) -> 3(empty) -> 2(B1: cos base_url) -> 2(B2: hw backup_url)
    // MUST merge ONLY trailing consecutive 2(B1)+2(B2), NOT mix superseded 2(A)!
    const interleaved2322 = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, uposA), makeVarintField(701, 1n)]), // superseded!
          makeBytesField(3, new Uint8Array(0)), // clears 2(A)
          makeMessageField(2, [makeStringField(1, uposCosB), makeVarintField(702, 2n)]), // live B1
          makeMessageField(2, [makeStringField(2, uposB), makeVarintField(703, 3n)]), // live B2
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(interleaved2322)).toBe(uposCosB);
    const opt2322 = optimizePlayViewGrpcPayload(interleaved2322, {
      preferredHosts: ['upos-sz-mirrorcos.bilivideo.com', 'upos-sz-mirrorcosb.bilivideo.com'],
    });
    expect(opt2322.changed).toBe(true);
    const decoded2322 = decodeFinalStreamOneof(
      getLastBytes(decodeFields(getLastBytes(decodeFields(opt2322.payload), 1)!), 5)!
    );
    expect(decoded2322.activeTag).toBe(2);
    expect(getLastString(decoded2322.merged, 1)).toBe(uposCosB);
    expect(getLastVarint(decoded2322.merged, 701)).toBeUndefined(); // superseded 2(A) NOT mixed in!
    expect(getLastVarint(decoded2322.merged, 702)).toBe(2n);
    expect(getLastVarint(decoded2322.merged, 703)).toBe(3n);
    const backups2322 = decoded2322.merged
      .filter((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_BYTES)
      .map((f) => getLastString([f], 2));
    expect(backups2322).toEqual([
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/20/20/200/streamB.m4s?e=b&os=hwbv&upsig=sigB',
      uposB,
    ]);

    // Case 4: Superseded UPOS branch cleared by trailing empty SegmentVideo or MCDN DashVideo MUST NOT be sampled
    const deadUposClearedByEmpty = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, uposA)]),
          makeBytesField(3, new Uint8Array(0)),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(deadUposClearedByEmpty)).toBeNull();

    const deadUposClearedByMcdn = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, uposA)]),
          makeBytesField(3, new Uint8Array(0)),
          makeMessageField(2, [makeStringField(1, SAMPLE_MCDN)]),
        ]),
      ]),
    ]);
    expect(findSampleUposUrlFromGrpc(deadUposClearedByMcdn)).toBeNull();
  });

  it('P2-B regression: never empties backup_url when JSON media item has missing, empty-string, or null primary key (audio/dolby/flac/durl + pure MCDN)', () => {
    // 1) Completely missing primary keys + no preferred hosts (e.g. auto probe all 403) -> MUST preserve [U] intact!
    const missingPrimaryNoPref: Record<string, unknown> = {
      code: 0,
      data: {
        dash: {
          audio: [{ id: 30280, backup_url: [SAMPLE_UPOS_HW] }],
          dolby: { audio: [{ id: 30250, backup_url: [SAMPLE_UPOS_COS] }] },
          flac: { audio: { id: 30251, backup_url: [SAMPLE_UPOS_HW] } },
        },
        durl: [{ order: 1, backup_url: [SAMPLE_MCDN] }],
      },
    };
    expect(optimizePlayUrlJson(missingPrimaryNoPref, { preferredHosts: [] })).toBe(false);
    const d1 = missingPrimaryNoPref.data as Record<string, unknown>;
    const dash1 = d1.dash as Record<string, unknown>;
    expect(((dash1.audio as Array<Record<string, unknown>>)[0]!).backup_url).toEqual([SAMPLE_UPOS_HW]);
    expect((((dash1.dolby as Record<string, unknown>).audio as Array<Record<string, unknown>>)[0]!).backup_url).toEqual([SAMPLE_UPOS_COS]);
    expect(((dash1.flac as Record<string, unknown>).audio as Record<string, unknown>).backup_url).toEqual([SAMPLE_UPOS_HW]);
    expect(((d1.durl as Array<Record<string, unknown>>)[0]!).backup_url).toEqual([SAMPLE_MCDN]);

    // 2) Completely missing primary keys + preferred host 'ali' -> writes [ali(U), U] into backup_url (never drops primary!)
    const missingPrimaryWithPref: Record<string, unknown> = {
      code: 0,
      data: {
        dash: {
          audio: [{ id: 30280, backup_url: [SAMPLE_UPOS_HW] }],
          dolby: { audio: [{ id: 30250, backup_url: [SAMPLE_UPOS_COS] }] },
          flac: { audio: { id: 30251, backup_url: [SAMPLE_MCDN, SAMPLE_UPOS_HW] } },
        },
        durl: [{ order: 1, backup_url: [SAMPLE_MCDN] }],
      },
    };
    expect(
      optimizePlayUrlJson(missingPrimaryWithPref, {
        preferredHosts: ['upos-sz-mirrorali.bilivideo.com'],
      })
    ).toBe(true);
    const d2 = missingPrimaryWithPref.data as Record<string, unknown>;
    const dash2 = d2.dash as Record<string, unknown>;
    expect(((dash2.audio as Array<Record<string, unknown>>)[0]!).backup_url).toEqual([
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os',
      SAMPLE_UPOS_HW,
    ]);
    expect((((dash2.dolby as Record<string, unknown>).audio as Array<Record<string, unknown>>)[0]!).backup_url).toEqual([
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=cosbv&upsig=sig456&uparams=e,os',
      SAMPLE_UPOS_COS,
    ]);
    expect(((dash2.flac as Record<string, unknown>).audio as Record<string, unknown>).backup_url).toEqual([
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os',
      SAMPLE_UPOS_HW,
      SAMPLE_MCDN,
    ]);
    // Pure MCDN with no primary key still stays [SAMPLE_MCDN]
    expect(((d2.durl as Array<Record<string, unknown>>)[0]!).backup_url).toEqual([SAMPLE_MCDN]);

    // 3) Empty-string "" and null primary keys -> primary key receives valid non-empty URL and remaining backups survive
    const emptyAndNullPrimary: Record<string, unknown> = {
      code: 0,
      data: {
        dash: {
          audio: [{ id: 30280, base_url: '', backup_url: [SAMPLE_UPOS_HW] }],
          dolby: { audio: [{ id: 30250, base_url: null, backup_url: [SAMPLE_UPOS_COS] }] },
          flac: { audio: { id: 30251, baseUrl: null, backupUrl: [SAMPLE_MCDN] } },
        },
        durl: [
          { order: 1, url: '', backup_url: [SAMPLE_MCDN, SAMPLE_PCDN_SZBDYD] },
          { order: 2, url: SAMPLE_MCDN, backup_url: [SAMPLE_PCDN_SZBDYD] },
        ],
      },
    };
    expect(
      optimizePlayUrlJson(emptyAndNullPrimary, {
        preferredHosts: ['upos-sz-mirrorali.bilivideo.com'],
      })
    ).toBe(true);
    const d3 = emptyAndNullPrimary.data as Record<string, unknown>;
    const dash3 = d3.dash as Record<string, unknown>;
    const aud3 = (dash3.audio as Array<Record<string, unknown>>)[0]!;
    expect(aud3.base_url).toBe(
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig123&uparams=e,os'
    );
    expect(aud3.backup_url).toEqual([SAMPLE_UPOS_HW]);

    const dolby3 = ((dash3.dolby as Record<string, unknown>).audio as Array<Record<string, unknown>>)[0]!;
    expect(dolby3.base_url).toBe(
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=cosbv&upsig=sig456&uparams=e,os'
    );
    expect(dolby3.backup_url).toEqual([SAMPLE_UPOS_COS]);

    const flac3 = (dash3.flac as Record<string, unknown>).audio as Record<string, unknown>;
    expect(flac3.baseUrl).toBe(SAMPLE_MCDN);
    expect(flac3.backupUrl).toEqual([]);

    const durl3_0 = (d3.durl as Array<Record<string, unknown>>)[0]!;
    expect(durl3_0.url).toBe(SAMPLE_MCDN);
    expect(durl3_0.backup_url).toEqual([SAMPLE_PCDN_SZBDYD]);
    const durl3_1 = (d3.durl as Array<Record<string, unknown>>)[1]!;
    expect(durl3_1.url).toBe(SAMPLE_MCDN);
    expect(durl3_1.backup_url).toEqual([SAMPLE_PCDN_SZBDYD]);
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
        'upos-sz-mirrorhwb.bilivideo.com': { status: 403, delayMs: 5 }, // fast but 403 -> rejected!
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

      // 6) Rejects HTTP 302 and Location-redirecting edges during root & range probes,
      // passes 'auto-redirect': false on every probe, normalizes string status codes, and invalidates stale mirrorhw cache
      expect(normalizeHttpStatus('206')).toBe(206);
      expect(normalizeHttpStatus(undefined, '959')).toBe(959);
      expect(normalizeHttpStatus(' 302 ')).toBe(302);
      expect(normalizeHttpStatus('abc')).toBe(0);
      expect(normalizeHttpStatus(-1)).toBe(0);
      expect(normalizeHttpStatus(200.5)).toBe(0);

      backing[CDN_CACHE_STORE_KEY] = JSON.stringify({
        bestHost: 'upos-sz-mirrorhw.bilivideo.com',
        rankedHosts: ['upos-sz-mirrorhw.bilivideo.com'],
        latencies: { 'upos-sz-mirrorhw.bilivideo.com': 20 },
        ts: tExpired + CDN_FAIL_COOLDOWN_MS + 2000,
      });
      expect(readCdnCache(30 * 60 * 1000, tExpired + CDN_FAIL_COOLDOWN_MS + 2500).hit).toBe(false);

      probedUrls.length = 0;
      const autoRedirectFlags: Array<boolean | undefined> = [];
      globalThis.$httpClient = {
        get: (opts, cb) => {
          const url = typeof opts === 'string' ? opts : opts.url;
          probedUrls.push(url);
          autoRedirectFlags.push(typeof opts === 'string' ? undefined : opts['auto-redirect']);
          const host = parseStreamUrl(url)?.host ?? '';
          if (host === 'upos-sz-mirror08c.bilivideo.com') {
            // Simulate string status '302' redirect to PCDN -> MUST be rejected even on root probe!
            cb(null, { status: '302', headers: { Location: 'https://zz12.yirujs.com/' } }, '');
            return;
          }
          if (host === 'upos-sz-mirror08h.bilivideo.com') {
            // Simulate a 200 with Location header -> MUST be rejected!
            cb(null, { status: 200, headers: { location: 'https://zz13.yirujs.com/' } }, '');
            return;
          }
          // Simulate string status '959' from compatibility layer -> normalized to 959 and accepted!
          cb(null, { status: '959', headers: {} }, '');
        },
      };
      const redirectFiltered = await resolvePreferredCdnHosts(
        { ...DEFAULT_CONFIG, enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtlMinutes: 30 },
        logger,
        {
          candidates: [
            'upos-sz-mirrorhw.bilivideo.com', // filtered out before probing!
            'upos-hz-mirrorakam.akamaized.net', // filtered out before probing!
            'upos-sz-mirror08c.bilivideo.com', // string '302' rejected
            'upos-sz-mirror08h.bilivideo.com', // Location header rejected
            'upos-sz-mirrorhwb.bilivideo.com', // string '959' normalized & accepted
          ],
          now: tExpired + CDN_FAIL_COOLDOWN_MS + 3000,
        }
      );
      expect(probedUrls).toHaveLength(3);
      expect(autoRedirectFlags).toEqual([false, false, false]);
      expect(redirectFiltered).toEqual(['upos-sz-mirrorhwb.bilivideo.com']);

      // 7) Argument parsing for new CDN options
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
