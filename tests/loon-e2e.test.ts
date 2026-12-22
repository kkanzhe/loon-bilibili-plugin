import { gzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { getTraceSlotIndex, type SponsorBlockEndpointKind } from '../src/handlers/sponsorblock.js';
import { unwrapGrpcFrame, wrapGrpcFrame } from '../src/proto/grpc.js';
import {
  decodeFields,
  encodeFields,
  getLastBytes,
  getLastFixed32,
  getLastString,
  getLastVarint,
  hasField,
  makeBytesField,
  makeFixed32Field,
  makeMessageField,
  makeStringField,
  makeVarintField,
  WIRE_TYPE_BYTES,
  WIRE_TYPE_FIXED32,
  WIRE_TYPE_VARINT,
} from '../src/proto/wire.js';

const ROOT_DIR = path.resolve(process.cwd());
const REQUEST_BUNDLE = readFileSync(path.join(ROOT_DIR, 'dist/bilibili.request.js'), 'utf8');
const RESPONSE_BUNDLE = readFileSync(path.join(ROOT_DIR, 'dist/bilibili.response.js'), 'utf8');
const JSON_BUNDLE = readFileSync(path.join(ROOT_DIR, 'dist/bilibili.json.js'), 'utf8');

interface MockHttpCall {
  url: string;
  timeout?: number;
  headers?: Record<string, string>;
  'auto-redirect'?: boolean;
}

interface LoonVmRunOptions {
  script: string;
  request: { url: string; body?: string | Uint8Array; headers?: Record<string, string> };
  response?: { status?: number; body?: string | Uint8Array; headers?: Record<string, string> };
  argument?: unknown;
  store?: Map<string, string>;
  failStringWrites?: boolean;
  nowMs?: number;
  httpMock?: (opts: MockHttpCall) => {
    status: number | string;
    body: string;
    headers?: Record<string, string>;
    error?: string;
  };
  isLoon?: boolean;
}

interface MockNotificationCall {
  title: string;
  subtitle: string;
  content: string;
}

function runInLoonVm(options: LoonVmRunOptions): Promise<{
  doneResult: Record<string, unknown>;
  httpCalls: MockHttpCall[];
  notifications: MockNotificationCall[];
  store: Map<string, string>;
}> {
  const store = options.store ?? new Map<string, string>();
  const httpCalls: MockHttpCall[] = [];
  const notifications: MockNotificationCall[] = [];
  const DateImpl =
    options.nowMs !== undefined
      ? Object.assign(
          function MockDate(...args: unknown[]): Date {
            return args.length === 0 ? new Date(options.nowMs!) : new (Date as unknown as new (...a: unknown[]) => Date)(...args);
          },
          { now: () => options.nowMs!, parse: Date.parse, UTC: Date.UTC }
        )
      : Date;

  return new Promise((resolve, reject) => {
    let settled = false;
    const context: Record<string, unknown> = {
      console: { log: () => {}, warn: () => {}, error: () => {} },
      Uint8Array,
      ArrayBuffer,
      DataView,
      BigInt,
      TextEncoder,
      TextDecoder,
      JSON,
      Math,
      Date: DateImpl,
      RegExp,
      Map,
      Set,
      Promise,
      Error,
      RangeError,
      TypeError,
      setTimeout,
      clearTimeout,
      encodeURIComponent,
      decodeURIComponent,
      $request: options.request,
      $response: options.response,
      $argument: options.argument,
      $loon: options.isLoon === false ? undefined : 'iPhone 3.5.1(992)',
      $persistentStore: {
        read: (key: string) => (store.has(key) ? store.get(key)! : null),
        write: (val: string | null | undefined, key?: string) => {
          if (!key) return false;
          // Strict Loon storage contract: ONLY null/undefined deletes the key; "" stays stored!
          if (val === null || val === undefined) {
            store.delete(key);
            return true;
          }
          if (options.failStringWrites) {
            return false;
          }
          store.set(key, String(val));
          return true;
        },
      },
      $notification: {
        post: (title: string, subtitle: string, content: string) => {
          notifications.push({ title, subtitle, content });
        },
      },
      $httpClient: {
        get: (
          opts: MockHttpCall | string,
          cb: (err: unknown, resp: { status: number | string; headers: Record<string, string> }, data: string) => void
        ) => {
          const call: MockHttpCall = typeof opts === 'string' ? { url: opts } : opts;
          httpCalls.push(call);
          const mockRes = options.httpMock
            ? options.httpMock(call)
            : { status: 404, body: 'Not Found' };
          queueMicrotask(() => {
            cb(mockRes.error ?? null, { status: mockRes.status, headers: mockRes.headers ?? {} }, mockRes.body);
          });
        },
      },
      $done: (val?: Record<string, unknown>) => {
        if (!settled) {
          settled = true;
          resolve({ doneResult: val ?? {}, httpCalls, notifications, store });
        }
      },
    };

    try {
      vm.runInNewContext(options.script, context, { timeout: 5000 });
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}

function extractViewProgressPoints(body: unknown): Array<{ from: number; to: number; content: string }> {
  const frame = unwrapGrpcFrame(body, 200)!;
  const root = decodeFields(frame.payload);
  const videoGuide = decodeFields(getLastBytes(root, 1)!);
  const videoPoint = decodeFields(getLastBytes(videoGuide, 2)!);
  return videoPoint
    .filter((f) => f.fieldNumber === 1)
    .map((f) => {
      const pf = decodeFields(f.bytes!);
      return {
        from: Number(getLastVarint(pf, 2)),
        to: Number(getLastVarint(pf, 3)),
        content: getLastString(pf, 4) ?? '',
      };
    });
}

describe('Simulated Loon VM E2E tests against built dist/*.js bundles', () => {
  it('matches all target Bilibili URLs with the generated plugin [Script] regexes', () => {
    const lpx = readFileSync(path.join(ROOT_DIR, 'dist/bilibili-purify.lpx'), 'utf8');
    const scriptRegexes = Array.from(
      lpx.matchAll(/^(?:http-request|http-response)\s+(\S+)\s+/gm)
    ).map((m: RegExpExecArray) => new RegExp(m[1]!));

    const expectedUrls = [
      'https://grpc.biliapi.net/bilibili.app.interface.v1.Teenagers/ModeStatus',
      'https://app.bilibili.com/x/v2/account/mode/status?access_key=abc',
      'https://api.bilibili.com/x/v2/account/teenagers/status',
      'https://app.bilibili.com/x/v2/splash/list?mobi_app=iphone',
      'https://grpc.biliapi.net/bilibili.app.splash.v1.Splash/List',
      'https://app.bilibili.com/x/v2/feed/index?idx=1',
      'https://app.bilibili.com/x/v2/feed/index/story?idx=1',
      'https://api.bilibili.com/pgc/page/channel?mobi_app=iphone',
      'https://api.bilibili.com/ogv/page/v2/bangumi?mobi_app=ipad',
      'https://api.bilibili.com/ogv/page/v2/cinema?mobi_app=ipad',
      'https://api.bilibili.com/pgc/activity/deliver/material/receive?foo=1',
      'https://app.bilibili.com/x/vip/ads/materials?foo=1',
      'https://app.bilibili.com/x/resource/top/activity?foo=1',
      'https://api.bilibili.com/pgc/view/v2/app/season?season_id=123',
      'https://grpc.biliapi.net/bilibili.app.show.v1.Popular/Index',
      'https://grpc.biliapi.net/bilibili.app.show.popular.v1.Popular/Index',
      'https://grpc.biliapi.net/bilibili.app.dynamic.v2.Dynamic/DynAll',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/PlayPause',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewEndPage',
      'https://grpc.biliapi.net/bilibili.app.view.v1.View/TFInfo',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/View',
      'https://grpc.biliapi.net/bilibili.app.view.v1.View/View',
      'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite',
      'https://grpc.biliapi.net/bilibili.app.playurl.v1.PlayURL/PlayView',
      'https://grpc.biliapi.net/bilibili.pgc.gateway.player.v2.PlayURL/PlayView',
      'https://api.bilibili.com/x/player/playurl?bvid=BV1Yo3sz6EbG&cid=30808542485',
      'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Yo3sz6EbG&cid=30808542485',
      'https://api.bilibili.com/pgc/player/web/playurl?ep_id=123',
      'https://app.bilibili.com/pgc/player/api/playurl?ep_id=123',
      'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmView',
      'https://grpc.biliapi.net/bilibili.main.community.reply.v1.Reply/MainList',
      'https://api.bilibili.com/x/v2/reply/main?oid=123',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
      'https://app.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
      'https://grpc.bilibili.com/bilibili.app.viewunite.v1.View/ViewProgress?foo=1',
      'https://app.biliapi.com/bilibili.community.service.dm.v1.DM/DmSegMobile',
      'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
      'https://app.biliapi.net/x/v2/feed/index?idx=1',
      'https://api.biliapi.net/x/v2/reply/main?oid=123',
    ];

    for (const url of expectedUrls) {
      expect(scriptRegexes.some((rx) => rx.test(url)), `Expected regex match for ${url}`).toBe(true);
    }
  });

  it('1) removes teenager popup via gRPC (gzip preserved) and JSON', async () => {
    const reqBody = wrapGrpcFrame(encodeFields([makeVarintField(1, 1)]), 1);
    const { doneResult } = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.interface.v1.Teenagers/ModeStatus' },
      response: { status: 200, body: reqBody },
      argument: { removeTeenagerPopup: true, logLevel: 'off' },
    });

    const outBody = doneResult.body as Uint8Array;
    expect(outBody).toBeInstanceOf(Uint8Array);
    expect(outBody[0]).toBe(1);
    const unwrapped = unwrapGrpcFrame(outBody, 200)!;
    const hex = Array.from(unwrapped.payload)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    expect(hex).toBe('0a11080212097465656e616765727320002a00');

    const jsonRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://app.bilibili.com/x/v2/account/teenagers/status' },
      response: {
        status: 200,
        body: JSON.stringify({ code: 0, data: { teenagers_status: 1, show_popup: true } }),
      },
      argument: '[removeTeenagerPopup=true]',
    });
    const parsed = JSON.parse(jsonRes.doneResult.body as string);
    expect(parsed.data.teenagers_status).toBe(0);
    expect(parsed.data.show_popup).toBe(false);
  });

  it('2) removes splash ads via JSON and gRPC', async () => {
    const jsonRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://app.bilibili.com/x/v2/splash/list?mobi_app=iphone' },
      response: {
        status: 200,
        body: JSON.stringify({ code: 0, data: { max_time: 5, show: [{ id: 1 }], list: [{ id: 2 }] } }),
      },
      argument: { removeSplashAd: true },
    });
    const parsed = JSON.parse(jsonRes.doneResult.body as string);
    expect(parsed.data.min_interval).toBe(31536000);
    expect(parsed.data.show).toEqual([]);
    expect(parsed.data.list).toEqual([]);

    const grpcRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.splash.v1.Splash/List' },
      response: { status: 200, body: wrapGrpcFrame(encodeFields([makeStringField(1, 'ad')]), 0) },
      argument: { removeSplashAd: true },
    });
    expect(unwrapGrpcFrame(grpcRes.doneResult.body, 200)?.payload.length).toBe(0);
  });

  it('3) removes home feed, story, popular, and dynamic ads', async () => {
    const feedRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://app.bilibili.com/x/v2/feed/index?idx=10' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            items: [
              { title: 'Normal', card_goto: 'av' },
              { title: 'Ad', card_goto: 'ad_web_s', ad_info: {} },
            ],
          },
        }),
      },
    });
    expect(JSON.parse(feedRes.doneResult.body as string).data.items).toHaveLength(1);

    const storyRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://app.bilibili.com/x/v2/feed/index/story?idx=1' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            items: [
              { title: 'Story Keep', card_goto: 'vertical_av', story_cart_icon: {} },
              { title: 'Story Ad', card_goto: 'vertical_ad_av' },
            ],
          },
        }),
      },
    });
    const storyItems = JSON.parse(storyRes.doneResult.body as string).data.items;
    expect(storyItems).toHaveLength(1);
    expect(storyItems[0].story_cart_icon).toBeUndefined();

    const popPayload = encodeFields([
      makeMessageField(1, [makeMessageField(1, [makeMessageField(1, [makeStringField(2, 'Keep')])])]),
      makeMessageField(1, [makeMessageField(11, [makeStringField(1, 'AdCard')])]),
    ]);
    const popRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.show.v1.Popular/Index' },
      response: { status: 200, body: wrapGrpcFrame(popPayload, 0) },
    });
    expect(decodeFields(unwrapGrpcFrame(popRes.doneResult.body, 200)!.payload)).toHaveLength(1);

    const dynPayload = encodeFields([
      makeMessageField(1, [
        makeMessageField(1, [makeVarintField(1, 8)]),
        makeMessageField(1, [makeVarintField(1, 15)]),
      ]),
    ]);
    const dynRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.dynamic.v2.Dynamic/DynAll' },
      response: { status: 200, body: wrapGrpcFrame(dynPayload, 1) },
    });
    const dynOut = unwrapGrpcFrame(dynRes.doneResult.body, 200)!;
    expect(dynOut.compressedFlag).toBe(1);
    const listFields = decodeFields(getLastBytes(decodeFields(dynOut.payload), 1)!);
    expect(listFields).toHaveLength(1);
  });

  it('4) removes video pause ads and player overlays', async () => {
    for (const ep of [
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/PlayPause',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewEndPage',
      'https://grpc.biliapi.net/bilibili.app.view.v1.View/TFInfo',
    ]) {
      const res = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: ep },
        response: { status: 200, body: wrapGrpcFrame(encodeFields([makeStringField(1, 'ad')]), 1) },
      });
      const out = unwrapGrpcFrame(res.doneResult.body, 200)!;
      expect(out.compressedFlag).toBe(1);
      expect(out.payload.length).toBe(0);
    }

    const viewUniteRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/View' },
      response: {
        status: 200,
        body: wrapGrpcFrame(
          encodeFields([
            makeMessageField(3, [makeBytesField(7, new Uint8Array([1]))]),
            makeBytesField(7, new Uint8Array([9])),
          ]),
          0
        ),
      },
    });
    const vuFields = decodeFields(unwrapGrpcFrame(viewUniteRes.doneResult.body, 200)!.payload);
    expect(hasField(vuFields, 7)).toBe(false);

    const legacyViewRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.view.v1.View/View' },
      response: {
        status: 200,
        body: wrapGrpcFrame(
          encodeFields([
            makeBytesField(31, new Uint8Array([1])),
            makeMessageField(10, [makeStringField(1, 'Keep')]),
            makeMessageField(10, [makeBytesField(28, new Uint8Array([5]))]),
          ]),
          0
        ),
      },
    });
    const lvFields = decodeFields(unwrapGrpcFrame(legacyViewRes.doneResult.body, 200)!.payload);
    expect(hasField(lvFields, 31)).toBe(false);
    expect(lvFields.filter((f) => f.fieldNumber === 10)).toHaveLength(1);

    const pvuRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: {
        status: 200,
        body: wrapGrpcFrame(
          encodeFields([makeMessageField(9, [makeVarintField(1, 1), makeBytesField(2, new Uint8Array([1]))])]),
          0
        ),
      },
    });
    const pvuViewInfo = decodeFields(
      getLastBytes(decodeFields(unwrapGrpcFrame(pvuRes.doneResult.body, 200)!.payload), 9)!
    );
    expect(hasField(pvuViewInfo, 2)).toBe(false);

    const dmViewRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmView' },
      response: {
        status: 200,
        body: wrapGrpcFrame(
          encodeFields([
            makeBytesField(18, new Uint8Array([1])),
            makeMessageField(22, [
              makeMessageField(1, [makeStringField(4, '#VOTE#'), makeStringField(5, '正常投票')]),
              makeMessageField(1, [makeStringField(4, '#MALL#'), makeStringField(5, '商业推广')]),
            ]),
            makeBytesField(25, new Uint8Array([2])),
          ]),
          0
        ),
      },
    });
    const dmFields = decodeFields(unwrapGrpcFrame(dmViewRes.doneResult.body, 200)!.payload);
    expect(hasField(dmFields, 18)).toBe(false);
    expect(hasField(dmFields, 25)).toBe(false);
    const dmCmds = decodeFields(getLastBytes(dmFields, 22)!)
      .filter((f) => f.fieldNumber === 1)
      .map((f) => getLastString(decodeFields(f.bytes!), 4));
    expect(dmCmds).toEqual(['#VOTE#']);
  });

  it('4b) D1 DmView bundle matrix: strips content promo URLs even with is_ad=false while preserving prose bare domains, #VOTE#/#ATTENTION#/#UP#, and unknown fields', async () => {
    const promoUrlWithIsAdFalse = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '优惠推广 https://jd.com/synthetic-promotion'),
      makeStringField(9, '{"is_ad":false}'),
    ]);
    const proseBareDomainIsAdFalse = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '本课讲解 jd.com 的 DNS 配置'),
      makeStringField(9, '{"is_ad":false}'),
    ]);
    const extraUrlIsAdFalse = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '查看详情'),
      makeStringField(9, '{"url":"https://jd.com/item","is_ad":false}'),
    ]);
    const adTagCmd = makeMessageField(1, [
      makeStringField(4, '#AD#'),
      makeStringField(5, '广告标签'),
      makeStringField(9, '{"is_ad":false}'),
    ]);
    const isAdTrueCmd = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '普通文案'),
      makeStringField(9, '{"is_ad":true}'),
    ]);
    const goodsIdCmd = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '普通文案'),
      makeStringField(9, '{"is_ad":false,"goods_id":"12345"}'),
    ]);
    const voteCmd = makeMessageField(1, [
      makeStringField(4, '#VOTE#'),
      makeStringField(5, '投票选项'),
      makeVarintField(6, 15000),
      makeStringField(901, 'vote-unknown'),
    ]);
    const attentionCmd = makeMessageField(1, [
      makeStringField(4, '#ATTENTION#'),
      makeStringField(5, '一键三连'),
      makeVarintField(6, 20000),
    ]);
    const upCmd = makeMessageField(1, [
      makeStringField(4, '#UP#'),
      makeStringField(5, 'UP主互动'),
      makeVarintField(6, 25000),
    ]);

    const dmViewPayload = encodeFields([
      makeBytesField(18, new Uint8Array([1])), // activity_meta (drop)
      makeMessageField(22, [
        promoUrlWithIsAdFalse,
        proseBareDomainIsAdFalse,
        extraUrlIsAdFalse,
        adTagCmd,
        isAdTrueCmd,
        goodsIdCmd,
        voteCmd,
        attentionCmd,
        upCmd,
        makeBytesField(777, new Uint8Array([0xde, 0xad, 0xbe, 0xef])), // container unknown field
      ]),
      makeBytesField(25, new Uint8Array([2])), // qoe (drop)
      makeBytesField(888, new Uint8Array([0xca, 0xfe, 0xba, 0xbe])), // root unknown field
    ]);

    const res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmView' },
      response: { status: 200, body: wrapGrpcFrame(dmViewPayload, 0) },
      argument: { removePauseAd: true, logLevel: 'off' },
    });

    const outFields = decodeFields(unwrapGrpcFrame(res.doneResult.body, 200)!.payload);
    expect(hasField(outFields, 18)).toBe(false);
    expect(hasField(outFields, 25)).toBe(false);
    expect(getLastBytes(outFields, 888)).toEqual(new Uint8Array([0xca, 0xfe, 0xba, 0xbe]));

    const cmdContainer = decodeFields(getLastBytes(outFields, 22)!);
    expect(getLastBytes(cmdContainer, 777)).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    const keptEntries = cmdContainer
      .filter((f) => f.fieldNumber === 1)
      .map((f) => {
        const ef = decodeFields(f.bytes!);
        return {
          command: getLastString(ef, 4),
          content: getLastString(ef, 5),
          unknown901: getLastString(ef, 901),
        };
      });

    expect(keptEntries).toEqual([
      { command: '#LINK#', content: '本课讲解 jd.com 的 DNS 配置', unknown901: undefined },
      { command: '#VOTE#', content: '投票选项', unknown901: 'vote-unknown' },
      { command: '#ATTENTION#', content: '一键三连', unknown901: undefined },
      { command: '#UP#', content: 'UP主互动', unknown901: undefined },
    ]);
  });

  it('4c) DmView bundle (no global URL/URLSearchParams): parses real hostnames & JSON-escaped schemes across url/link/jump_url/target_url without path/query false positives', async () => {
    const keepDefs: Array<{ cmd: string; label: string; extra: string; unknown?: Uint8Array }> = [
      { cmd: '#LINK#', label: 'keep-url-vip-path-false', extra: '{"is_ad":false,"url":"https://docs.example.test/vip.com/manual"}' },
      { cmd: '#LINK#', label: 'keep-link-3cn-query-false', extra: '{"is_ad":false,"link":"https://docs.example.test/?topic=/3.cn/manual"}' },
      { cmd: '#LINK#', label: 'keep-jump-jd-path-false', extra: '{"is_ad":false,"jump_url":"https://docs.example.test/jd.com/guide"}' },
      { cmd: '#LINK#', label: 'keep-target-vip-path-noflag', extra: '{"target_url":"https://docs.example.test/vip.com/manual"}' },
      { cmd: '#LINK#', label: 'keep-url-3cn-query-noflag', extra: '{"url":"https://docs.example.test/?topic=/3.cn/manual"}' },
      { cmd: '#LINK#', label: 'keep-link-jd-path-noflag', extra: '{"link":"https://docs.example.test/jd.com/guide"}' },
      { cmd: '#LINK#', label: 'keep-notjd', extra: '{"url":"https://notjd.com/"}' },
      { cmd: '#LINK#', label: 'keep-jd-prefix-host', extra: '{"url":"https://jd.com.example.test/"}' },
      { cmd: '#LINK#', label: 'keep-userinfo', extra: '{"url":"https://jd.com@docs.example.test/"}' },
      { cmd: '#LINK#', label: 'keep-bili-video', extra: '{"jump_url":"bilibili://video/123"}' },
      { cmd: '#VOTE#', label: 'keep-vote', extra: '{"q":"1"}', unknown: new Uint8Array([0x11, 0x22]) },
      { cmd: '#ATTENTION#', label: 'keep-attention', extra: '{"type":2}' },
      { cmd: '#UP#', label: 'keep-up', extra: '{"icon":"x"}' },
      { cmd: '#GRADE#', label: 'keep-grade', extra: '{"score":5}' },
    ];

    const dropDefs: Array<{ label: string; extra: string }> = [
      { label: 'drop-upper-port-dot', extra: '{"is_ad":false,"url":"HTTPS://ITEM.JD.COM.:8443/p"}' },
      { label: 'drop-3cn', extra: '{"is_ad":false,"link":"https://3.cn/abc"}' },
      { label: 'drop-vip', extra: '{"is_ad":false,"jump_url":"https://vip.com/x"}' },
      { label: 'drop-b23-cm-ad', extra: '{"is_ad":false,"target_url":"https://b23.tv/cm-ad"}' },
      { label: 'drop-tbopen-slash', extra: '{"is_ad":false,"url":"tbopen:\\/\\/item"}' },
      { label: 'drop-tbopen-unicode', extra: '{"is_ad":false,"url":"tbopen:\\u002f\\u002fitem"}' },
    ];

    const allCmds = [
      ...keepDefs.map((d) =>
        makeMessageField(1, [
          makeStringField(4, d.cmd),
          makeStringField(5, d.label),
          makeStringField(9, d.extra),
          ...(d.unknown ? [makeBytesField(909, d.unknown)] : []),
        ])
      ),
      ...dropDefs.map((d) =>
        makeMessageField(1, [
          makeStringField(4, '#LINK#'),
          makeStringField(5, d.label),
          makeStringField(9, d.extra),
        ])
      ),
    ];

    const payload = encodeFields([
      makeMessageField(22, [...allCmds, makeBytesField(778, new Uint8Array([0xaa, 0xbb]))]),
      makeBytesField(889, new Uint8Array([0xcc, 0xdd])),
    ]);

    const res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmView' },
      response: { status: 200, body: wrapGrpcFrame(payload, 0) },
      argument: { removePauseAd: true, logLevel: 'off' },
    });

    const outFields = decodeFields(unwrapGrpcFrame(res.doneResult.body, 200)!.payload);
    expect(getLastBytes(outFields, 889)).toEqual(new Uint8Array([0xcc, 0xdd]));

    const cmdFields = decodeFields(getLastBytes(outFields, 22)!);
    expect(getLastBytes(cmdFields, 778)).toEqual(new Uint8Array([0xaa, 0xbb]));

    const kept = cmdFields
      .filter((f) => f.fieldNumber === 1)
      .map((f) => {
        const ef = decodeFields(f.bytes!);
        return {
          cmd: getLastString(ef, 4),
          label: getLastString(ef, 5),
          unknown: getLastBytes(ef, 909),
        };
      });

    expect(kept.map((k) => k.label)).toEqual(keepDefs.map((d) => d.label));
    expect(kept.find((k) => k.label === 'keep-vote')?.unknown).toEqual(new Uint8Array([0x11, 0x22]));
  });

  it('4d) DmView bundle (no global URL/URLSearchParams): preserves parenthesized query examples inside doc URLs while dropping standalone parenthesized schemes/commercial URLs', async () => {
    const urlKeys = ['url', 'link', 'jump_url', 'target_url'] as const;
    const slashEscapes: Array<{ name: string; encode: (s: string) => string }> = [
      { name: 'slash', encode: (s) => s.replace(/\//g, '\\/') },
      { name: 'u002f', encode: (s) => s.replace(/\//g, '\\u002f') },
    ];
    const queryExamples = [
      { name: 'tbopen', raw: 'https://docs.example.test/?example=(tbopen://item)' },
      { name: 'jd', raw: 'https://docs.example.test/?example=(https://jd.com/item)' },
      { name: 'vip', raw: 'https://docs.example.test/?q=(vip.com)' },
    ] as const;

    const keepDefs: Array<{ cmd: string; content: string; extra: string; unknown?: Uint8Array }> = [];
    for (const key of urlKeys) {
      for (const esc of slashEscapes) {
        for (const isAdFalse of [true, false]) {
          for (const ex of queryExamples) {
            const label = `keep-${key}-${esc.name}-${isAdFalse ? 'adFalse' : 'noAd'}-${ex.name}`;
            const escapedUrl = esc.encode(ex.raw);
            const extra = isAdFalse
              ? `{"is_ad":false,"${key}":"${escapedUrl}"}`
              : `{"${key}":"${escapedUrl}"}`;
            keepDefs.push({ cmd: '#LINK#', content: label, extra });
          }
        }
      }
    }
    keepDefs.push(
      {
        cmd: '#LINK#',
        content: '参考 https://docs.example.test/?example=(tbopen://item)',
        extra: '{}',
      },
      {
        cmd: '#LINK#',
        content: '参考 https://docs.example.test/?example=(https://jd.com/item)',
        extra: '{}',
      },
      {
        cmd: '#LINK#',
        content: '参考 https://docs.example.test/?q=(vip.com)',
        extra: '{}',
      },
      {
        cmd: '#LINK#',
        content: '参考 (https://docs.example.test/?example=(tbopen://item))',
        extra: '{}',
      },
      {
        cmd: '#LINK#',
        content: '参考 https://docs.example.test/?url=https://jd.com/item',
        extra: '{"is_ad":false}',
      },
      {
        cmd: '#LINK#',
        content: 'extra-desc-doc-query-eq',
        extra: '{"is_ad":false,"description":"参考 https://docs.example.test/?url=https://jd.com/item"}',
      },
      {
        cmd: '#LINK#',
        content: 'extra-url-doc-query-eq',
        extra: '{"is_ad":false,"url":"https://docs.example.test/?url=https://jd.com/item"}',
      },
      {
        cmd: '#LINK#',
        content: '示例 myhttps://jd.com/item',
        extra: '{"is_ad":false}',
      },
      {
        cmd: '#LINK#',
        content: '示例 foo_tbopen://item',
        extra: '{"is_ad":false}',
      },
      { cmd: '#VOTE#', content: 'keep-vote-4d', extra: '{"q":"1"}', unknown: new Uint8Array([0xde, 0xad]) },
      { cmd: '#ATTENTION#', content: 'keep-attention-4d', extra: '{"type":2}' },
      { cmd: '#UP#', content: 'keep-up-4d', extra: '{"icon":"x"}' },
      { cmd: '#GRADE#', content: 'keep-grade-4d', extra: '{"score":5}' }
    );

    const dropDefs: Array<{ content: string; extra: string }> = [
      { content: '点击 (tbopen://item)', extra: '{"is_ad":false}' },
      { content: '点击 (https://jd.com/item)', extra: '{"is_ad":false}' },
      { content: '(https://docs.example.test/)(tbopen://item)', extra: '{"is_ad":false}' },
      { content: '文档 https://docs.example.test/ 优惠 tbopen://item', extra: '{"is_ad":false}' },
      { content: '优惠 (vip.com)', extra: '{}' },
      { content: 'URL=https://jd.com/item', extra: '{"is_ad":false}' },
      { content: '点击https://jd.com/item', extra: '{"is_ad":false}' },
      {
        content: 'drop-extra-desc-eq-jd',
        extra: '{"is_ad":false,"description":"URL=https://jd.com/item"}',
      },
      {
        content: 'drop-extra-desc-cjk-jd',
        extra: '{"is_ad":false,"description":"点击https://jd.com/item"}',
      },
      { content: '点击tbopen://item', extra: '{"is_ad":false}' },
      { content: 'link=tbopen://item', extra: '{"is_ad":false}' },
      {
        content: '混合字段-商业链接',
        extra:
          '{"is_ad":false,"url":"https://docs.example.test/?example=(tbopen://item)","jump_url":"https://jd.com/item"}',
      },
      {
        content: '混合字段-商业唤端',
        extra:
          '{"is_ad":false,"url":"https://docs.example.test/?example=(tbopen://item)","jump_url":"tbopen:\\/\\/item"}',
      },
    ];
    for (const key of urlKeys) {
      dropDefs.push(
        { content: `drop-${key}-slash`, extra: `{"is_ad":false,"${key}":"tbopen:\\/\\/item"}` },
        { content: `drop-${key}-u002f`, extra: `{"is_ad":false,"${key}":"tbopen:\\u002f\\u002fitem"}` }
      );
    }

    const allCmds = [
      ...keepDefs.map((d) =>
        makeMessageField(1, [
          makeStringField(4, d.cmd),
          makeStringField(5, d.content),
          makeStringField(9, d.extra),
          ...(d.unknown ? [makeBytesField(911, d.unknown)] : []),
        ])
      ),
      ...dropDefs.map((d) =>
        makeMessageField(1, [
          makeStringField(4, '#LINK#'),
          makeStringField(5, d.content),
          makeStringField(9, d.extra),
        ])
      ),
    ];

    const payload = encodeFields([
      makeMessageField(22, [...allCmds, makeBytesField(779, new Uint8Array([0x12, 0x34]))]),
      makeBytesField(890, new Uint8Array([0x56, 0x78])),
    ]);

    const res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmView' },
      response: { status: 200, body: wrapGrpcFrame(payload, 0) },
      argument: { removePauseAd: true, logLevel: 'off' },
    });

    const outFields = decodeFields(unwrapGrpcFrame(res.doneResult.body, 200)!.payload);
    expect(getLastBytes(outFields, 890)).toEqual(new Uint8Array([0x56, 0x78]));

    const cmdFields = decodeFields(getLastBytes(outFields, 22)!);
    expect(getLastBytes(cmdFields, 779)).toEqual(new Uint8Array([0x12, 0x34]));

    const kept = cmdFields
      .filter((f) => f.fieldNumber === 1)
      .map((f) => {
        const ef = decodeFields(f.bytes!);
        return {
          cmd: getLastString(ef, 4),
          content: getLastString(ef, 5),
          unknown: getLastBytes(ef, 911),
        };
      });

    expect(kept.map((k) => k.content)).toEqual(keepDefs.map((d) => d.content));
    expect(kept.find((k) => k.content === 'keep-vote-4d')?.unknown).toEqual(new Uint8Array([0xde, 0xad]));
  });

  it('5) removes comment top ads while preserving normal UP pinned reply (gRPC and JSON)', async () => {
    const replyPayload = encodeFields([
      makeBytesField(11, new Uint8Array([1])),
      makeBytesField(27, new Uint8Array([2])),
      makeMessageField(14, [makeMessageField(12, [makeStringField(1, 'UP 主置顶说明')])]),
      makeMessageField(14, [makeMessageField(12, [makeStringField(1, '购买 https://b23.tv/cm-123')])]),
    ]);
    const res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.main.community.reply.v1.Reply/MainList' },
      response: { status: 200, body: wrapGrpcFrame(replyPayload, 0) },
    });
    const fields = decodeFields(unwrapGrpcFrame(res.doneResult.body, 200)!.payload);
    expect(hasField(fields, 11)).toBe(false);
    expect(hasField(fields, 27)).toBe(false);
    expect(fields.filter((f) => f.fieldNumber === 14)).toHaveLength(1);

    const jsonRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://api.bilibili.com/x/v2/reply/main?oid=12345' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            cm: { id: 1 },
            cm_info: { ads: [] },
            top_replies: [
              { content: { message: '普通置顶评论' } },
              { content: { message: '推广 https://mall.bilibili.com/x' } },
            ],
          },
        }),
      },
    });
    const parsed = JSON.parse(jsonRes.doneResult.body as string);
    expect(parsed.data.cm).toBeUndefined();
    expect(parsed.data.top_replies).toHaveLength(1);
  });

  it('6) runs SponsorBlock request->response flow with Loon 3000ms timeout, varint VideoPoints, and 6-min Danmaku', async () => {
    const sharedStore = new Map<string, string>();
    const aid = 114782732553975n; // BV1Yo3sz6EbG
    const cid = 987654321n;
    const mockSegmentsJson = JSON.stringify([
      { actionType: 'skip', category: 'sponsor', segment: [45.4, 92.2], cid: '987654321', videoDuration: 500.4 },
      { actionType: 'skip', category: 'selfpromo', segment: [410, 440], cid: '987654321', videoDuration: 500.4 },
    ]);

    const viewProgressReqBody = wrapGrpcFrame(
      encodeFields([makeVarintField(1, aid), makeVarintField(2, cid)]),
      0
    );

    const loonArgObj = {
      enableSponsorBlock: true,
      bsbServer: 'https://bsb.mugendaimewtype.com/',
      bsbCategories: 'sponsor,selfpromo',
      bsbDanmakuHint: true,
      bsbNotify: true,
      logLevel: 'off',
    };

    // Step A: bilibili.request.js pre-fetches segments & warms strictly (bvid, cid)-keyed cache
    const reqRun = await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        body: viewProgressReqBody,
      },
      argument: loonArgObj,
      store: sharedStore,
      httpMock: () => ({ status: 200, body: mockSegmentsJson }),
      isLoon: true,
    });

    expect(reqRun.doneResult).toEqual({});
    expect(reqRun.httpCalls).toHaveLength(1);
    expect(reqRun.httpCalls[0]?.timeout).toBe(3000);
    expect(reqRun.httpCalls[0]?.url).toBe(
      'https://bsb.mugendaimewtype.com/api/skipSegments?videoID=BV1Yo3sz6EbG&categories=%5B%22sponsor%22%2C%22selfpromo%22%5D'
    );
    expect(reqRun.httpCalls[0]?.url).not.toContain('//api/skipSegments');

    // Step B: bilibili.response.js injects VideoPoints from cache using verifiable current $request.body
    const viewProgressResBody = wrapGrpcFrame(
      encodeFields([makeBytesField(4, new Uint8Array([1, 2]))]),
      1
    );
    const respRun = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        body: viewProgressReqBody,
      },
      response: { status: 200, body: viewProgressResBody },
      argument: loonArgObj,
      store: sharedStore,
      isLoon: true,
    });

    // Zero extra HTTP calls because keyed cache hit!
    expect(respRun.httpCalls).toHaveLength(0);
    // Notification sent once on hit!
    expect(respRun.notifications).toHaveLength(1);
    expect(respRun.notifications[0]?.title).toBe('B站空降助手');
    expect(respRun.notifications[0]?.subtitle).toBe('BV1Yo3sz6EbG');
    expect(respRun.notifications[0]?.content).toContain('🟢 赞助广告 00:45→01:32');
    expect(respRun.notifications[0]?.content).toContain('🟡 自我推广 06:50→07:20');

    const vpOut = unwrapGrpcFrame(respRun.doneResult.body, 200)!;
    expect(vpOut.compressedFlag).toBe(1);
    const vpRoot = decodeFields(vpOut.payload);
    // B2: field 4 (dm) must be preserved intact during SponsorBlock injection!
    expect(hasField(vpRoot, 4)).toBe(true);
    const videoPoint = decodeFields(getLastBytes(decodeFields(getLastBytes(vpRoot, 1)!), 2)!);
    expect(getLastVarint(videoPoint, 3)).toBe(1n);
    const points = videoPoint.filter((f) => f.fieldNumber === 1);
    // Continuous chapters: [0..45] 正片, [45..93] sponsor, [93..410] 正片, [410..440] selfpromo, [440..500] 正片
    expect(points).toHaveLength(5);
    const pt1 = decodeFields(points[1]!.bytes!);
    expect(pt1.find((f) => f.fieldNumber === 1)?.wireType).toBe(WIRE_TYPE_VARINT);
    expect(pt1.find((f) => f.fieldNumber === 2)?.wireType).toBe(WIRE_TYPE_VARINT);
    expect(pt1.find((f) => f.fieldNumber === 3)?.wireType).toBe(WIRE_TYPE_VARINT);
    expect(getLastVarint(pt1, 2)).toBe(45n);
    expect(getLastVarint(pt1, 3)).toBe(93n);
    expect(extractViewProgressPoints(respRun.doneResult.body)).toEqual([
      { from: 0, to: 45, content: '正片' },
      { from: 45, to: 93, content: '🟢 赞助广告' },
      { from: 93, to: 410, content: '正片' },
      { from: 410, to: 440, content: '🟡 自我推广' },
      { from: 440, to: 500, content: '正片' },
    ]);

    // Step C: DmSegMobile with verifiable $request.body for segment_index=1 (0..360s)
    const dmSegReqBody = wrapGrpcFrame(
      encodeFields([
        makeVarintField(1, aid),
        makeVarintField(2, cid),
        makeVarintField(3, 1),
        makeVarintField(4, 1),
      ]),
      0
    );
    const dmSegRespRun = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: dmSegReqBody,
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: loonArgObj,
      store: sharedStore,
      isLoon: true,
    });
    // Notification deduplicated within 120s for same (bvid, cid)!
    expect(dmSegRespRun.notifications).toHaveLength(0);
    const dmElems = decodeFields(unwrapGrpcFrame(dmSegRespRun.doneResult.body, 200)!.payload).filter(
      (f) => f.fieldNumber === 1
    );
    // Long sponsor [45.4..92.2] emits 3 reminders: 45400, 51400, 57400
    expect(dmElems).toHaveLength(3);
    const elemFields = decodeFields(dmElems[0]!.bytes!);
    expect(getLastVarint(elemFields, 3)).toBe(1n); // mode = 1
    expect(getLastVarint(elemFields, 4)).toBe(36n); // fontsize = 36
    expect(getLastVarint(elemFields, 5)).toBe(65382n); // sponsor bright green 0x00FF66
    expect(getLastString(elemFields, 7)).toBe('【🪂空降 ▸ 🟢赞助广告】点此跳至 01:32 ⏩');
    expect(getLastVarint(elemFields, 9)).toBe(10n); // weight = 10
    expect(getLastVarint(elemFields, 13)).toBe(1048576n); // attr = 1 << 20
    expect(getLastString(elemFields, 10)).toBe('airborne:92200');
    expect(getLastVarint(elemFields, 2)).toBe(45400n);
  });

  it('6b) runs multi-category default SponsorBlock E2E with cross-category chapter boundaries, bright colored fontsize=36 danmaku, and optional bsbReturnJump', async () => {
    const sharedStore = new Map<string, string>();
    const aid = 114782732553975n; // BV1Yo3sz6EbG
    const cid = 777888999n;
    const mockMultiCatJson = JSON.stringify([
      { actionType: 'skip', category: 'intro', segment: [0, 30.1], cid: '777888999', videoDuration: 420 },
      { actionType: 'skip', category: 'sponsor', segment: [30.2, 60], cid: '777888999', videoDuration: 420 },
      { actionType: 'skip', category: 'outro', segment: [350, 380], cid: '777888999', videoDuration: 420 },
    ]);

    const vpReq = wrapGrpcFrame(encodeFields([makeVarintField(1, aid), makeVarintField(2, cid)]), 0);
    const dmReq1 = wrapGrpcFrame(
      encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 1)]),
      0
    );
    const dmReq2 = wrapGrpcFrame(
      encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 2)]),
      0
    );

    // 1) Default arguments (omitting bsbCategories & bsbReturnJump) request all 6 default categories
    const reqRun = await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        body: vpReq,
      },
      argument: { enableSponsorBlock: true, logLevel: 'off' },
      store: sharedStore,
      httpMock: () => ({ status: 200, body: mockMultiCatJson }),
    });
    expect(reqRun.httpCalls).toHaveLength(1);
    expect(reqRun.httpCalls[0]?.url).toBe(
      'https://bsb.mugendaimewtype.com/api/skipSegments?videoID=BV1Yo3sz6EbG&categories=%5B%22sponsor%22%2C%22selfpromo%22%2C%22intro%22%2C%22outro%22%2C%22interaction%22%2C%22preview%22%5D'
    );

    // 2) ViewProgress preserves cross-category rounding boundaries ([0..31] intro, [31..60] sponsor) & emits colored notification
    const vpResp = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        body: vpReq,
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: { enableSponsorBlock: true, bsbNotify: true, logLevel: 'off' },
      store: sharedStore,
    });
    expect(extractViewProgressPoints(vpResp.doneResult.body)).toEqual([
      { from: 0, to: 31, content: '🩵 片头' },
      { from: 31, to: 60, content: '🟢 赞助广告' },
      { from: 60, to: 350, content: '正片' },
      { from: 350, to: 380, content: '🔵 片尾' },
      { from: 380, to: 420, content: '正片' },
    ]);
    expect(vpResp.notifications).toHaveLength(1);
    expect(vpResp.notifications[0]?.content).toContain(
      '🩵 片头 00:00→00:30 · 🟢 赞助广告 00:30→01:00 · 🔵 片尾 05:50→06:20'
    );

    // 3) DmSegMobile with default bsbReturnJump=false emits NO return-jump danmaku
    const dmSeg1Default = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: dmReq1,
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, logLevel: 'off' },
      store: sharedStore,
    });
    const defaultElems1 = decodeFields(unwrapGrpcFrame(dmSeg1Default.doneResult.body, 200)!.payload)
      .filter((f) => f.fieldNumber === 1)
      .map((f) => decodeFields(f.bytes!));
    // intro (0,6,12) + sponsor (30.2,36.2,42.2) + outro (350,356) = 8 forward danmaku, 0 return jumps
    expect(defaultElems1).toHaveLength(8);
    expect(defaultElems1.some((ef) => (getLastString(ef, 7) ?? '').includes('回看'))).toBe(false);
    expect(getLastVarint(defaultElems1[0]!, 4)).toBe(36n);
    expect(getLastVarint(defaultElems1[0]!, 5)).toBe(61695n); // intro cyan 0x00F0FF
    expect(getLastVarint(defaultElems1[3]!, 5)).toBe(65382n); // sponsor green 0x00FF66
    expect(getLastVarint(defaultElems1[6]!, 5)).toBe(6333946n); // outro sky blue 0x60A5FA

    // 4) DmSegMobile with bsbReturnJump=true injects return-jump danmaku in exact 6-min windows
    const dmSeg1Ret = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: dmReq1,
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, bsbReturnJump: true, logLevel: 'off' },
      store: sharedStore,
    });
    const retElems1 = decodeFields(unwrapGrpcFrame(dmSeg1Ret.doneResult.body, 200)!.payload)
      .filter((f) => f.fieldNumber === 1)
      .map((f) => decodeFields(f.bytes!));
    expect(retElems1).toHaveLength(10); // 8 forward + 2 return (intro @ 30100, sponsor @ 60000)
    const ret1 = retElems1.filter((ef) => (getLastString(ef, 7) ?? '').startsWith('【↩回看'));
    expect(ret1).toHaveLength(2);
    expect(Number(getLastVarint(ret1[0]!, 2))).toBe(30100);
    expect(getLastString(ret1[0]!, 10)).toBe('airborne:0');
    expect(getLastVarint(ret1[0]!, 5)).toBe(61695n);
    expect(Number(getLastVarint(ret1[1]!, 2))).toBe(60000);
    expect(getLastString(ret1[1]!, 10)).toBe('airborne:30200');
    expect(getLastVarint(ret1[1]!, 5)).toBe(65382n);

    const dmSeg2Ret = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: dmReq2,
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, bsbReturnJump: true, logLevel: 'off' },
      store: sharedStore,
    });
    const retElems2 = decodeFields(unwrapGrpcFrame(dmSeg2Ret.doneResult.body, 200)!.payload)
      .filter((f) => f.fieldNumber === 1)
      .map((f) => decodeFields(f.bytes!));
    // outro forward (362000) + outro return (380000 -> airborne:350000)
    expect(retElems2).toHaveLength(2);
    const ret2 = retElems2.filter((ef) => (getLastString(ef, 7) ?? '').startsWith('【↩回看'));
    expect(ret2).toHaveLength(1);
    expect(Number(getLastVarint(ret2[0]!, 2))).toBe(380000);
    expect(getLastVarint(ret2[0]!, 4)).toBe(36n);
    expect(getLastVarint(ret2[0]!, 5)).toBe(6333946n);
    expect(getLastString(ret2[0]!, 7)).toBe('【↩回看 ▸ 🔵片尾起点】点此回到 05:50');
    expect(getLastString(ret2[0]!, 10)).toBe('airborne:350000');

    // 5) When bsbDanmakuHint=false, bsbReturnJump=true MUST NOT inject any danmaku
    const dmDisabled = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: dmReq2,
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: false, bsbReturnJump: true, logLevel: 'off' },
      store: sharedStore,
    });
    expect(dmDisabled.doneResult).toEqual({});
  });

  it('6c) clamps DmSegMobile forward/returnJump danmaku & notifications to videoDuration (end-of-video visibility, OOB skip, and 359s/360s 6-min boundary)', async () => {
    const aid = 114782732553975n; // BV1Yo3sz6EbG

    // Case A: [90, 110] + OOB [110, 120] on videoDuration=100 -> chapters [0..90, 90..100],
    // forward jumps to 100000 (01:40), returnJump placed at 99000 (strictly < 100s) -> airborne:90000
    {
      const store = new Map<string, string>();
      const cid = 111222333n;
      const mockJson = JSON.stringify([
        { actionType: 'skip', category: 'outro', segment: [90, 110], cid: '111222333', videoDuration: 100 },
        { actionType: 'skip', category: 'sponsor', segment: [110, 120], cid: '111222333', videoDuration: 100 },
      ]);
      const vpReq = wrapGrpcFrame(encodeFields([makeVarintField(1, aid), makeVarintField(2, cid)]), 0);
      const dmReq1 = wrapGrpcFrame(
        encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 1)]),
        0
      );
      const arg = {
        enableSponsorBlock: true,
        bsbDanmakuHint: true,
        bsbReturnJump: true,
        bsbNotify: true,
        logLevel: 'off',
      };

      const vpResp = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress', body: vpReq },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: arg,
        store,
        httpMock: () => ({ status: 200, body: mockJson }),
      });
      expect(extractViewProgressPoints(vpResp.doneResult.body)).toEqual([
        { from: 0, to: 90, content: '正片' },
        { from: 90, to: 100, content: '🔵 片尾' },
      ]);
      expect(vpResp.notifications).toHaveLength(1);
      expect(vpResp.notifications[0]?.content).toContain('🔵 片尾 01:30→01:40');
      expect(vpResp.notifications[0]?.content).not.toContain('01:50');

      const dmResp = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile', body: dmReq1 },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: arg,
        store,
      });
      const elems = decodeFields(unwrapGrpcFrame(dmResp.doneResult.body, 200)!.payload)
        .filter((f) => f.fieldNumber === 1)
        .map((f) => decodeFields(f.bytes!));
      expect(elems.map((ef) => Number(getLastVarint(ef, 2)))).toEqual([90000, 96000, 99000]);
      expect(getLastString(elems[0]!, 10)).toBe('airborne:100000');
      expect(getLastString(elems[0]!, 7)).toBe('【🪂空降 ▸ 🔵片尾】点此跳至 01:40 ⏩');
      expect(getLastString(elems[2]!, 10)).toBe('airborne:90000');
      expect(getLastString(elems[2]!, 7)).toBe('【↩回看 ▸ 🔵片尾起点】点此回到 01:30');
    }

    // Case B: Pure OOB [110, 120] on videoDuration=100 -> both ViewProgress and DmSegMobile pass through {}
    {
      const store = new Map<string, string>();
      const cid = 111222334n;
      const mockOob = JSON.stringify([
        { actionType: 'skip', category: 'sponsor', segment: [110, 120], cid: '111222334', videoDuration: 100 },
      ]);
      const dmReq1 = wrapGrpcFrame(
        encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 1)]),
        0
      );
      const dmOob = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile', body: dmReq1 },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: { enableSponsorBlock: true, bsbDanmakuHint: true, bsbReturnJump: true, bsbNotify: true, logLevel: 'off' },
        store,
        httpMock: () => ({ status: 200, body: mockOob }),
      });
      expect(dmOob.doneResult).toEqual({});
      expect(dmOob.notifications).toHaveLength(0);
    }

    // Case C: [350, 380] on videoDuration=359 -> seg1 gets forward (350s, 356s -> 05:59) + return @ 358s;
    // non-existent seg2 passes through {} untouched!
    {
      const store = new Map<string, string>();
      const cid = 111222335n;
      const mock359 = JSON.stringify([
        { actionType: 'skip', category: 'outro', segment: [350, 380], cid: '111222335', videoDuration: 359 },
      ]);
      const dmReq1 = wrapGrpcFrame(
        encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 1)]),
        0
      );
      const dmReq2 = wrapGrpcFrame(
        encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 2)]),
        0
      );
      const arg = { enableSponsorBlock: true, bsbDanmakuHint: true, bsbReturnJump: true, bsbNotify: false, logLevel: 'off' };

      const seg1Resp = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile', body: dmReq1 },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: arg,
        store,
        httpMock: () => ({ status: 200, body: mock359 }),
      });
      const elems1 = decodeFields(unwrapGrpcFrame(seg1Resp.doneResult.body, 200)!.payload)
        .filter((f) => f.fieldNumber === 1)
        .map((f) => decodeFields(f.bytes!));
      expect(elems1.map((ef) => Number(getLastVarint(ef, 2)))).toEqual([350000, 356000, 358000]);
      expect(getLastString(elems1[0]!, 10)).toBe('airborne:359000');
      expect(getLastString(elems1[0]!, 7)).toBe('【🪂空降 ▸ 🔵片尾】点此跳至 05:59 ⏩');
      expect(getLastString(elems1[2]!, 10)).toBe('airborne:350000');
      expect(getLastString(elems1[2]!, 7)).toBe('【↩回看 ▸ 🔵片尾起点】点此回到 05:50');

      const seg2Resp = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile', body: dmReq2 },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: arg,
        store,
      });
      expect(seg2Resp.doneResult).toEqual({});
    }

    // Case D: [350, 365] on exact 6-min videoDuration=360 -> return lands at 359000 in seg1, seg2 untouched {}
    {
      const store = new Map<string, string>();
      const cid = 111222336n;
      const mock360 = JSON.stringify([
        { actionType: 'skip', category: 'outro', segment: [350, 365], cid: '111222336', videoDuration: 360 },
      ]);
      const dmReq1 = wrapGrpcFrame(
        encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 1)]),
        0
      );
      const dmReq2 = wrapGrpcFrame(
        encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1), makeVarintField(4, 2)]),
        0
      );
      const arg = { enableSponsorBlock: true, bsbDanmakuHint: true, bsbReturnJump: true, bsbNotify: false, logLevel: 'off' };

      const seg1Resp = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile', body: dmReq1 },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: arg,
        store,
        httpMock: () => ({ status: 200, body: mock360 }),
      });
      const elems1 = decodeFields(unwrapGrpcFrame(seg1Resp.doneResult.body, 200)!.payload)
        .filter((f) => f.fieldNumber === 1)
        .map((f) => decodeFields(f.bytes!));
      expect(elems1.map((ef) => Number(getLastVarint(ef, 2)))).toEqual([350000, 356000, 359000]);
      expect(getLastString(elems1[0]!, 10)).toBe('airborne:360000');
      expect(getLastString(elems1[2]!, 10)).toBe('airborne:350000');

      const seg2Resp = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile', body: dmReq2 },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: arg,
        store,
      });
      expect(seg2Resp.doneResult).toEqual({});
    }
  });

  it('7) prevents cross-video and cross-cid SponsorBlock leakage on interleaved/missing-body requests', async () => {
    const sharedStore = new Map<string, string>();
    const aidA = 170001n; // BV17x411w7KC
    const cidA1 = 1001n;
    const cidA2 = 1002n;
    const aidB = 455017605n; // BV1Q541167Qg
    const cidB = 2002n;

    const httpMock = (call: MockHttpCall) => {
      if (call.url.includes('BV17x411w7KC')) {
        return {
          status: 200,
          body: JSON.stringify([
            { actionType: 'skip', category: 'sponsor', segment: [10, 20], cid: '1001' },
            { actionType: 'skip', category: 'sponsor', segment: [55, 75], cid: '1002' },
          ]),
        };
      }
      if (call.url.includes('BV1Q541167Qg')) {
        return {
          status: 200,
          body: JSON.stringify([
            { actionType: 'skip', category: 'sponsor', segment: [200, 220], cid: '2002' },
          ]),
        };
      }
      return { status: 404, body: 'Not Found' };
    };

    const arg = {
      enableSponsorBlock: true,
      bsbServer: 'https://bsb.mugendaimewtype.com',
      bsbCategories: 'sponsor',
      bsbDanmakuHint: true,
      logLevel: 'off',
    };

    const reqBodyA1 = wrapGrpcFrame(encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA1)]), 0);
    const reqBodyA2 = wrapGrpcFrame(encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA2)]), 0);
    const reqBodyB = wrapGrpcFrame(encodeFields([makeVarintField(1, aidB), makeVarintField(2, cidB)]), 0);

    // Interleaved requests: Req A1, then Req B, then Req A2
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress', body: reqBodyA1 },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress', body: reqBodyB },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress', body: reqBodyA2 },
      argument: arg,
      store: sharedStore,
      httpMock,
    });

    // CRITICAL REGRESSION: Resp A arrives WITHOUT $request.body (no verifiable identity).
    // Must degrade safely and return {} — NEVER inject B's [200, 220] or A2's [55, 75]!
    const respMissingBody = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress' },
      response: { status: 200, body: wrapGrpcFrame(encodeFields([makeBytesField(4, new Uint8Array([1]))]), 0) },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    expect(respMissingBody.doneResult).toEqual({});

    // Resp A1 WITH its own $request.body -> gets ONLY [10, 20]
    const respA1 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress', body: reqBodyA1 },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    expect(extractViewProgressPoints(respA1.doneResult.body)).toEqual([
      { from: 0, to: 10, content: '正片' },
      { from: 10, to: 20, content: '🟢 赞助广告' },
    ]);

    // Resp A2 (same BV, different cid=1002!) -> gets ONLY [55, 75]
    const respA2 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress', body: reqBodyA2 },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    expect(extractViewProgressPoints(respA2.doneResult.body)).toEqual([
      { from: 0, to: 55, content: '正片' },
      { from: 55, to: 75, content: '🟢 赞助广告' },
    ]);

    // Resp B -> gets ONLY [200, 220]
    const respB = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress', body: reqBodyB },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    expect(extractViewProgressPoints(respB.doneResult.body)).toEqual([
      { from: 0, to: 200, content: '正片' },
      { from: 200, to: 220, content: '🟢 赞助广告' },
    ]);

    // Concurrent DmSegMobile: missing request body degrades safely, contradicting oid aborts cleanly
    const dmMissingBody = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile' },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    expect(dmMissingBody.doneResult).toEqual({});

    const dmReqA1 = wrapGrpcFrame(
      encodeFields([
        makeVarintField(1, aidA),
        makeVarintField(2, cidA1),
        makeVarintField(3, 1),
        makeVarintField(4, 1),
      ]),
      0
    );
    const dmContradictingOidReply = wrapGrpcFrame(
      encodeFields([makeMessageField(1, [makeVarintField(26, cidB), makeStringField(7, 'from B')])]),
      0
    );
    const dmMismatch = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile', body: dmReqA1 },
      response: { status: 200, body: dmContradictingOidReply },
      argument: arg,
      store: sharedStore,
      httpMock,
    });
    expect(dmMismatch.doneResult).toEqual({});
  });

  it('7b) correlates simulated bodyless responses strictly via x-bili-trace-id under concurrent out-of-order replay, conflict tombstones, and bsbNotify', async () => {
    const sharedStore = new Map<string, string>();
    const aidA = 170001n; // BV17x411w7KC
    const cidA1 = 1001n;
    const cidA2 = 1002n;
    const aidB = 455017605n; // BV1Q541167Qg
    const cidB = 2002n;

    const httpMock = (call: MockHttpCall) => {
      if (call.url.includes('BV17x411w7KC')) {
        return {
          status: 200,
          body: JSON.stringify([
            { actionType: 'skip', category: 'sponsor', segment: [10, 22], cid: '1001', videoDuration: 120 },
            { actionType: 'skip', category: 'sponsor', segment: [55, 75], cid: '1002', videoDuration: 180 },
          ]),
        };
      }
      if (call.url.includes('BV1Q541167Qg')) {
        return {
          status: 200,
          body: JSON.stringify([
            { actionType: 'skip', category: 'sponsor', segment: [200, 220], cid: '2002', videoDuration: 300 },
          ]),
        };
      }
      return { status: 404, body: 'Not Found' };
    };

    const argNotifyOn = {
      enableSponsorBlock: true,
      bsbServer: 'https://bsb.mugendaimewtype.com',
      bsbCategories: 'sponsor',
      bsbDanmakuHint: true,
      bsbNotify: true,
      logLevel: 'off',
    };
    const argNotifyOff = { ...argNotifyOn, bsbNotify: false };

    const reqBodyA1 = wrapGrpcFrame(encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA1)]), 0);
    const reqBodyA2 = wrapGrpcFrame(encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA2)]), 0);
    const reqBodyB = wrapGrpcFrame(encodeFields([makeVarintField(1, aidB), makeVarintField(2, cidB)]), 0);
    const dmReqA1 = wrapGrpcFrame(
      encodeFields([
        makeVarintField(1, aidA),
        makeVarintField(2, cidA1),
        makeVarintField(3, 1),
        makeVarintField(4, 1),
      ]),
      0
    );

    // Interleaved http-request calls with unique x-bili-trace-id; ALL must return {} (no upstream header mutation!)
    const rReqA1 = await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://app.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-a1-1111111111111111' },
        body: reqBodyA1,
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(rReqA1.doneResult).toEqual({});

    const rReqB = await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-b0-2222222222222222' },
        body: reqBodyB,
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(rReqB.doneResult).toEqual({});

    const rReqA2 = await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-a2-3333333333333333' },
        body: reqBodyA2,
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(rReqA2.doneResult).toEqual({});

    const rReqDmA1 = await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        headers: { 'x-bili-trace-id': 'trace-dm-4444444444444444' },
        body: dmReqA1,
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(rReqDmA1.doneResult).toEqual({});

    // Out-of-order responses WITHOUT $request.body (simulated bodyless http-response)
    // 1) Resp B arrives first (with bsbNotify: false -> must NOT send notification)
    const respB = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'X-Bili-Trace-Id': 'trace-b0-2222222222222222' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: argNotifyOff,
      store: sharedStore,
      httpMock,
    });
    expect(respB.notifications).toHaveLength(0);
    expect(extractViewProgressPoints(respB.doneResult.body)).toEqual([
      { from: 0, to: 200, content: '正片' },
      { from: 200, to: 220, content: '🟢 赞助广告' },
      { from: 220, to: 300, content: '正片' },
    ]);

    // 2) Resp A2 arrives second
    const respA2 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-a2-3333333333333333' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(respA2.notifications).toHaveLength(1);
    expect(extractViewProgressPoints(respA2.doneResult.body)).toEqual([
      { from: 0, to: 55, content: '正片' },
      { from: 55, to: 75, content: '🟢 赞助广告' },
      { from: 75, to: 180, content: '正片' },
    ]);

    // 3) Resp A1 arrives third (ViewProgress + DmSegMobile without $request.body)
    const respA1 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://app.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-a1-1111111111111111' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(respA1.notifications).toHaveLength(1);
    expect(extractViewProgressPoints(respA1.doneResult.body)).toEqual([
      { from: 0, to: 10, content: '正片' },
      { from: 10, to: 22, content: '🟢 赞助广告' },
      { from: 22, to: 120, content: '正片' },
    ]);

    // 4) DmSegMobile for A1 without $request.body succeeds via trace-dm-4444... and notification is deduped!
    const respDmA1 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        headers: { 'x-bili-trace-id': 'trace-dm-4444444444444444' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(respDmA1.notifications).toHaveLength(0); // deduped with respA1!
    const dmA1Elems = decodeFields(unwrapGrpcFrame(respDmA1.doneResult.body, 200)!.payload).filter(
      (f) => f.fieldNumber === 1
    );
    expect(dmA1Elems.length).toBeGreaterThanOrEqual(2);
    expect(getLastString(decodeFields(dmA1Elems[0]!.bytes!), 10)).toBe('airborne:22000');

    // 5) Replay of already-consumed trace ID returns {} (1:1 single-use guarantee!)
    const respReplay = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://app.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-a1-1111111111111111' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(respReplay.doneResult).toEqual({});

    // 6) Response with NO $request.body AND NO x-bili-trace-id returns {} untouched!
    const respNoTrace = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: {},
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(respNoTrace.doneResult).toEqual({});

    // 7) DmSegMobile via trace ID still aborts if response danmaku oid contradicts cid!
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        headers: { 'x-bili-trace-id': 'trace-dm-guard-55555555' },
        body: dmReqA1,
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    const dmMismatchTrace = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        headers: { 'x-bili-trace-id': 'trace-dm-guard-55555555' },
      },
      response: {
        status: 200,
        body: wrapGrpcFrame(
          encodeFields([makeMessageField(1, [makeVarintField(26, cidB), makeStringField(7, 'from B')])]),
          0
        ),
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(dmMismatchTrace.doneResult).toEqual({});

    // 8) Conflicting identity written under same x-bili-trace-id triggers conflict tombstone -> bodyless response passes through untouched!
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-conflict-66666666' },
        body: reqBodyA1,
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-conflict-66666666' },
        body: reqBodyB,
      },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    const respConflict = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'trace-conflict-66666666' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: argNotifyOn,
      store: sharedStore,
      httpMock,
    });
    expect(respConflict.doneResult).toEqual({});
  });

  it('7c) preserves normal ViewProgress business messages (viewunite dm #VOTE# and legacy video_guide Attention) under both removePauseAd=false and removePauseAd=true', async () => {
    const aid = 114782732553975n; // BV1Yo3sz6EbG
    const cid = 987654321n;
    const reqBody = wrapGrpcFrame(encodeFields([makeVarintField(1, aid), makeVarintField(2, cid)]), 0);
    const httpMock = () => ({
      status: 200,
      body: JSON.stringify([
        { actionType: 'skip', category: 'sponsor', segment: [30, 46], cid: '987654321', videoDuration: 141 },
      ]),
    });

    const viewUnitePayload = encodeFields([
      makeMessageField(1, [makeMessageField(1, [makeStringField(1, 'material-keep')])]),
      makeMessageField(4, [
        makeMessageField(1, [
          makeStringField(4, '#VOTE#'),
          makeStringField(5, '互动投票文案'),
          makeVarintField(6, 18000),
          makeStringField(901, 'unknown-cmd-field'),
        ]),
        makeMessageField(2, [makeVarintField(1, 5000)]),
        makeVarintField(902, 777n),
      ]),
    ]);

    const legacyPayload = encodeFields([
      makeMessageField(1, [
        makeMessageField(1, [makeVarintField(1, 4000)]), // Attention
        makeMessageField(2, [
          makeStringField(4, '#VOTE#'),
          makeStringField(5, '旧版投票'),
          makeVarintField(6, 20000),
        ]),
        makeStringField(903, 'legacy-guide-unknown'),
      ]),
      makeVarintField(904, 888n),
    ]);

    for (const removePauseAd of [false, true]) {
      const store = new Map<string, string>();
      const arg = {
        enableSponsorBlock: true,
        removePauseAd,
        bsbServer: 'https://bsb.mugendaimewtype.com',
        bsbCategories: 'sponsor',
        bsbDanmakuHint: true,
        bsbNotify: false,
        logLevel: 'off',
      };

      // ViewUnite ViewProgress
      const vuRes = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: {
          url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
          body: reqBody,
        },
        response: { status: 200, body: wrapGrpcFrame(viewUnitePayload, 0) },
        argument: arg,
        store,
        httpMock,
      });
      expect(extractViewProgressPoints(vuRes.doneResult.body)).toEqual([
        { from: 0, to: 30, content: '正片' },
        { from: 30, to: 46, content: '🟢 赞助广告' },
        { from: 46, to: 141, content: '正片' },
      ]);
      const vuRoot = decodeFields(unwrapGrpcFrame(vuRes.doneResult.body, 200)!.payload);
      expect(hasField(vuRoot, 4)).toBe(true);
      const dmResFields = decodeFields(getLastBytes(vuRoot, 4)!);
      const voteFields = decodeFields(getLastBytes(dmResFields, 1)!);
      expect(getLastString(voteFields, 4)).toBe('#VOTE#');
      expect(getLastString(voteFields, 5)).toBe('互动投票文案');
      expect(getLastVarint(voteFields, 6)).toBe(18000n);
      expect(getLastString(voteFields, 901)).toBe('unknown-cmd-field');
      expect(getLastVarint(dmResFields, 902)).toBe(777n);

      // Legacy view.v1 ViewProgress
      const lgRes = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: {
          url: 'https://grpc.biliapi.net/bilibili.app.view.v1.View/ViewProgress',
          body: reqBody,
        },
        response: { status: 200, body: wrapGrpcFrame(legacyPayload, 0) },
        argument: arg,
        store,
        httpMock,
      });
      const lgRoot = decodeFields(unwrapGrpcFrame(lgRes.doneResult.body, 200)!.payload);
      expect(hasField(lgRoot, 1)).toBe(true);
      const lgGuide = decodeFields(getLastBytes(lgRoot, 1)!);
      expect(getLastString(lgGuide, 903)).toBe('legacy-guide-unknown');
      expect(getLastString(decodeFields(getLastBytes(lgGuide, 2)!), 4)).toBe('#VOTE#');
      expect(getLastVarint(lgRoot, 904)).toBe(888n);
      expect(getLastVarint(lgRoot, 6)).toBe(1n);
      const lgPts = lgRoot
        .filter((f) => f.fieldNumber === 4)
        .map((f) => {
          const pf = decodeFields(f.bytes!);
          return {
            from: Number(getLastVarint(pf, 2)),
            to: Number(getLastVarint(pf, 3)),
            content: getLastString(pf, 4),
          };
        });
      expect(lgPts).toEqual([
        { from: 0, to: 30, content: '正片' },
        { from: 30, to: 46, content: '🟢 赞助广告' },
        { from: 46, to: 141, content: '正片' },
      ]);
    }
  });

  it('7d) enforces fixed 32-slot physical key bound & Loon null-delete GC across 130 burst requests in built bundles', async () => {
    const store = new Map<string, string>();
    const aidA = 170001n; // BV17x411w7KC
    const aidB = 455017605n; // BV1Q541167Qg
    const arg = {
      enableSponsorBlock: true,
      bsbServer: 'https://bsb.mugendaimewtype.com',
      bsbCategories: 'sponsor',
      bsbDanmakuHint: true,
      bsbNotify: false,
      logLevel: 'off',
    };
    const httpMock = () => ({
      status: 200,
      body: JSON.stringify([
        { actionType: 'skip', category: 'sponsor', segment: [10, 25], cid: '0', videoDuration: 120 },
      ]),
    });

    const t0 = 1_000_000;
    // 1) Replay 130 distinct trace requests at the same virtual timestamp through dist/bilibili.request.js
    for (let i = 0; i < 130; i += 1) {
      const reqBody = wrapGrpcFrame(
        encodeFields([makeVarintField(1, aidA), makeVarintField(2, BigInt(1000 + i))]),
        0
      );
      await runInLoonVm({
        script: REQUEST_BUNDLE,
        request: {
          url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
          headers: { 'x-bili-trace-id': `e2e-burst-${String(i).padStart(4, '0')}` },
          body: reqBody,
        },
        argument: arg,
        store,
        nowMs: t0,
        httpMock,
      });
    }

    const traceKeysAfter130 = Array.from(store.keys()).filter((k) => k.startsWith('bsb:t'));
    expect(traceKeysAfter130.every((k) => k.startsWith('bsb:tslot:v3:'))).toBe(true);
    expect(traceKeysAfter130.length).toBeLessThanOrEqual(32);
    expect(traceKeysAfter130.filter((k) => store.get(k) === '')).toHaveLength(0);
    let liveRecords = 0;
    for (const k of traceKeysAfter130) {
      const slotObj = JSON.parse(store.get(k)!) as { e: unknown[]; r?: number };
      expect(Array.isArray(slotObj.e)).toBe(true);
      expect(slotObj.e.length).toBeLessThanOrEqual(2);
      liveRecords += slotObj.e.length;
    }
    expect(liveRecords).toBeLessThanOrEqual(64);

    // 2) Advance clock +60_001ms and send 1 new request -> physically deletes all 31 other expired slots!
    const t1 = t0 + 60_001;
    const reqBodyB = wrapGrpcFrame(encodeFields([makeVarintField(1, aidB), makeVarintField(2, 2002n)]), 0);
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'e2e-fresh-0001' },
        body: reqBodyB,
      },
      argument: arg,
      store,
      nowMs: t1,
      httpMock,
    });
    const traceKeysAfterExpiry = Array.from(store.keys()).filter((k) => k.startsWith('bsb:t'));
    expect(traceKeysAfterExpiry).toHaveLength(1);
    expect(traceKeysAfterExpiry.filter((k) => store.get(k) === '')).toHaveLength(0);
    const remainingSlot = JSON.parse(store.get(traceKeysAfterExpiry[0]!)!) as {
      e: Array<Record<string, unknown>>;
      r?: number;
    };
    expect(remainingSlot.r).toBeUndefined();
    expect(remainingSlot.e).toHaveLength(1);
    expect(remainingSlot.e[0]?.k).toBe('view_progress:e2e-fresh-0001');

    // 3) Advance clock +2_000_000ms and read that expired trace via dist/bilibili.response.js ->
    //    returns {} untouched AND physically deletes the expired slot key (0 trace keys remain!)
    const t2 = t1 + 2_000_000;
    const expiredResp = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'e2e-fresh-0001' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: arg,
      store,
      nowMs: t2,
      httpMock,
    });
    expect(expiredResp.doneResult).toEqual({});
    expect(Array.from(store.keys()).filter((k) => k.startsWith('bsb:t'))).toHaveLength(0);

    // 4) Conflict under same traceId when string write fails falls back to storeDelete -> bodyless response returns {}
    const t3 = t2 + 1000;
    const reqBodyA = wrapGrpcFrame(encodeFields([makeVarintField(1, aidA), makeVarintField(2, 1001n)]), 0);
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'e2e-conflict-fw1' },
        body: reqBodyA,
      },
      argument: arg,
      store,
      nowMs: t3,
      httpMock,
    });
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'e2e-conflict-fw1' },
        body: reqBodyB,
      },
      argument: arg,
      store,
      failStringWrites: true,
      nowMs: t3 + 100,
      httpMock,
    });
    const conflictResp = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        headers: { 'x-bili-trace-id': 'e2e-conflict-fw1' },
      },
      response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
      argument: arg,
      store,
      nowMs: t3 + 200,
      httpMock,
    });
    expect(conflictResp.doneResult).toEqual({});
  });

  it('7e) C2 regression: never evicts unexpired slot entries/tombstones across all 9 reuse combos + 10th rejected-trace cooldown window', async () => {
    function findSameSlotTraceIds(endpointKind: SponsorBlockEndpointKind, targetSlot: number, count: number): string[] {
      const found: string[] = [];
      for (let i = 0; found.length < count && i < 10000; i += 1) {
        const candidate = `slot${String(i).padStart(4, '0')}`;
        if (getTraceSlotIndex(endpointKind, candidate) === targetSlot) {
          found.push(candidate);
        }
      }
      expect(found).toHaveLength(count);
      return found;
    }

    const aidA = 170001n; // BV17x411w7KC
    const cidA1 = 1001n;
    const cidA2 = 1002n;
    const aidB = 455017605n; // BV1Q541167Qg
    const cidB = 2002n;

    const arg = {
      enableSponsorBlock: true,
      bsbServer: 'https://bsb.mugendaimewtype.com',
      bsbCategories: 'sponsor',
      bsbDanmakuHint: true,
      bsbNotify: false,
      logLevel: 'off',
    };

    const httpMock = (call: MockHttpCall) => {
      if (call.url.includes('BV17x411w7KC')) {
        return {
          status: 200,
          body: JSON.stringify([
            { actionType: 'skip', category: 'sponsor', segment: [10, 25], cid: '1001', videoDuration: 500 },
            { actionType: 'skip', category: 'sponsor', segment: [400, 420], cid: '1001', videoDuration: 500 },
            { actionType: 'skip', category: 'sponsor', segment: [55, 75], cid: '1002', videoDuration: 500 },
          ]),
        };
      }
      if (call.url.includes('BV1Q541167Qg')) {
        return {
          status: 200,
          body: JSON.stringify([
            { actionType: 'skip', category: 'sponsor', segment: [200, 220], cid: '2002', videoDuration: 500 },
          ]),
        };
      }
      return { status: 404, body: 'Not Found' };
    };

    const vpReqA1 = wrapGrpcFrame(encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA1)]), 0);
    const vpReqA2 = wrapGrpcFrame(encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA2)]), 0);
    const vpReqB = wrapGrpcFrame(encodeFields([makeVarintField(1, aidB), makeVarintField(2, cidB)]), 0);
    const dmReqA1Seg1 = wrapGrpcFrame(
      encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA1), makeVarintField(3, 1), makeVarintField(4, 1)]),
      0
    );
    const dmReqA1Seg2 = wrapGrpcFrame(
      encodeFields([makeVarintField(1, aidA), makeVarintField(2, cidA1), makeVarintField(3, 1), makeVarintField(4, 2)]),
      0
    );

    const vpTraces = findSameSlotTraceIds('view_progress', 0, 3);
    const dmTraces = findSameSlotTraceIds('dm_seg', 0, 3);

    const scenarios: Array<{
      label: string;
      url: string;
      traces: string[];
      req1: Uint8Array;
      reqConflictSeed: Uint8Array;
      reqReused: Uint8Array;
    }> = [
      {
        label: 'different video (ViewProgress)',
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        traces: vpTraces,
        req1: vpReqA1,
        reqConflictSeed: vpReqB,
        reqReused: vpReqB,
      },
      {
        label: 'same video different cid (ViewProgress)',
        url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        traces: vpTraces,
        req1: vpReqA1,
        reqConflictSeed: vpReqA2,
        reqReused: vpReqA2,
      },
      {
        label: 'different segmentIndex (DmSegMobile)',
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        traces: dmTraces,
        req1: dmReqA1Seg1,
        reqConflictSeed: dmReqA1Seg2,
        reqReused: dmReqA1Seg2,
      },
    ];

    // 9 combinations: initial state ('active' | 'consumed' | 'conflict') x 3 reuse scenarios
    for (const initialState of ['active', 'consumed', 'conflict'] as const) {
      for (const sc of scenarios) {
        const store = new Map<string, string>();
        const [tPrimary, tPeer1, tPeer2] = sc.traces;
        const baseT = 1_000_000;

        // Step 1: record tPrimary for initial request
        await runInLoonVm({
          script: REQUEST_BUNDLE,
          request: { url: sc.url, headers: { 'x-bili-trace-id': tPrimary! }, body: sc.req1 },
          argument: arg,
          store,
          nowMs: baseT,
          httpMock,
        });

        if (initialState === 'consumed') {
          const consumedRes = await runInLoonVm({
            script: RESPONSE_BUNDLE,
            request: { url: sc.url, headers: { 'x-bili-trace-id': tPrimary! } },
            response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
            argument: arg,
            store,
            nowMs: baseT + 50,
            httpMock,
          });
          expect(consumedRes.doneResult.body, `Expected initial consume for ${sc.label}`).toBeDefined();
        } else if (initialState === 'conflict') {
          await runInLoonVm({
            script: REQUEST_BUNDLE,
            request: { url: sc.url, headers: { 'x-bili-trace-id': tPrimary! }, body: sc.reqConflictSeed },
            argument: arg,
            store,
            nowMs: baseT + 50,
            httpMock,
          });
        }

        // Step 2: 2 peer requests hit the EXACT SAME slot 0 within TTL (must NOT evict tPrimary!)
        await runInLoonVm({
          script: REQUEST_BUNDLE,
          request: { url: sc.url, headers: { 'x-bili-trace-id': tPeer1! }, body: sc.req1 },
          argument: arg,
          store,
          nowMs: baseT + 100,
          httpMock,
        });
        await runInLoonVm({
          script: REQUEST_BUNDLE,
          request: { url: sc.url, headers: { 'x-bili-trace-id': tPeer2! }, body: sc.req1 },
          argument: arg,
          store,
          nowMs: baseT + 200,
          httpMock,
        });

        // Step 3: tPrimary is reused for a different video/cid/segmentIndex within 60s
        await runInLoonVm({
          script: REQUEST_BUNDLE,
          request: { url: sc.url, headers: { 'x-bili-trace-id': tPrimary! }, body: sc.reqReused },
          argument: arg,
          store,
          nowMs: baseT + 300,
          httpMock,
        });

        // Step 4: late bodyless response for original tPrimary MUST safely pass through {} (zero leakage!)
        const lateResp = await runInLoonVm({
          script: RESPONSE_BUNDLE,
          request: { url: sc.url, headers: { 'x-bili-trace-id': tPrimary! } },
          response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
          argument: arg,
          store,
          nowMs: baseT + 301,
          httpMock,
        });
        expect(
          lateResp.doneResult,
          `C2 violation: leaked identity for state=${initialState}, scenario=${sc.label}`
        ).toEqual({});
      }
    }

    // 10th C2 case: 3rd trace rejected when slot is full must NOT be admitted if reused after
    // the original 2 entries expire while the rejected trace's own 60s cooldown window is still active!
    {
      const store = new Map<string, string>();
      const [t1, t2, tRejected] = vpTraces;
      const vpUrl = 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress';
      const t0 = 2_000_000;

      // Fill slot 0 with t1 & t2 at t0
      await runInLoonVm({
        script: REQUEST_BUNDLE,
        request: { url: vpUrl, headers: { 'x-bili-trace-id': t1! }, body: vpReqA1 },
        argument: arg,
        store,
        nowMs: t0,
        httpMock,
      });
      await runInLoonVm({
        script: REQUEST_BUNDLE,
        request: { url: vpUrl, headers: { 'x-bili-trace-id': t2! }, body: vpReqA1 },
        argument: arg,
        store,
        nowMs: t0 + 100,
        httpMock,
      });

      // At t0 + 20_000: tRejected (Video A) arrives in full slot 0 -> rejected, sets r = t0 + 80_000
      await runInLoonVm({
        script: REQUEST_BUNDLE,
        request: { url: vpUrl, headers: { 'x-bili-trace-id': tRejected! }, body: vpReqA1 },
        argument: arg,
        store,
        nowMs: t0 + 20_000,
        httpMock,
      });

      // At t0 + 65_000: t1 & t2 have expired (>= 60s), so e is empty, BUT r (t0 + 80_000) is still active!
      // tRejected is reused for Video B -> MUST still be rejected by cooldown window r!
      await runInLoonVm({
        script: REQUEST_BUNDLE,
        request: { url: vpUrl, headers: { 'x-bili-trace-id': tRejected! }, body: vpReqB },
        argument: arg,
        store,
        nowMs: t0 + 65_000,
        httpMock,
      });

      // Late bodyless response for Video A arrives with tRejected -> MUST return {} (never leak Video B!)
      const lateResp = await runInLoonVm({
        script: RESPONSE_BUNDLE,
        request: { url: vpUrl, headers: { 'x-bili-trace-id': tRejected! } },
        response: { status: 200, body: wrapGrpcFrame(new Uint8Array(0), 0) },
        argument: arg,
        store,
        nowMs: t0 + 65_100,
        httpMock,
      });
      expect(lateResp.doneResult).toEqual({});
    }
  });

  it('8) safely passes through forged 25-byte gzip bomb and real deflate bomb without OOM', async () => {
    // 25-byte forged 64 MiB ISIZE bomb
    const emptyGz = new Uint8Array(gzipSync(new Uint8Array(0)));
    new DataView(emptyGz.buffer).setUint32(emptyGz.length - 4, 64 * 1024 * 1024, true);
    const forged25 = new Uint8Array(5 + emptyGz.length);
    forged25[0] = 1;
    forged25[4] = emptyGz.length;
    forged25.set(emptyGz, 5);

    const rForged = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/View' },
      response: { status: 200, body: forged25 },
    });
    expect(rForged.doneResult).toEqual({});

    // Real 16 MiB deflate bomb with forged ISIZE=0
    const bombGz = new Uint8Array(gzipSync(new Uint8Array(16 * 1024 * 1024)));
    new DataView(bombGz.buffer).setUint32(bombGz.length - 4, 0, true);
    const bombFrame = new Uint8Array(5 + bombGz.length);
    bombFrame[0] = 1;
    new DataView(bombFrame.buffer).setUint32(1, bombGz.length, false);
    bombFrame.set(bombGz, 5);

    const rBomb = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/View' },
      response: { status: 200, body: bombFrame },
    });
    expect(rBomb.doneResult).toEqual({});
  });

  it('9) passes through truncated gzip trailers (1..8 bytes cut) untouched on ModeStatus & non-empty frames', async () => {
    const makeRawGrpcFrame = (inner: Uint8Array): Uint8Array => {
      const frame = new Uint8Array(5 + inner.length);
      frame[0] = 1;
      new DataView(frame.buffer).setUint32(1, inner.length, false);
      frame.set(inner, 5);
      return frame;
    };

    const emptyGz = gzipSync(new Uint8Array(0)); // 20 bytes
    const nonEmptyGz = gzipSync(encodeFields([makeVarintField(1, 1), makeStringField(2, 'test')]));

    for (const gz of [emptyGz, nonEmptyGz]) {
      for (let cut = 1; cut <= 8; cut += 1) {
        const truncatedFrame = makeRawGrpcFrame(gz.subarray(0, gz.length - cut));
        const res = await runInLoonVm({
          script: RESPONSE_BUNDLE,
          request: { url: 'https://grpc.biliapi.net/bilibili.app.interface.v1.Teenagers/ModeStatus' },
          response: { status: 200, body: truncatedFrame },
          argument: { removeTeenagerPopup: true, logLevel: 'off' },
        });
        expect(res.doneResult, `Expected pass-through {} when gzip truncated by ${cut} bytes`).toEqual({});
      }
    }
  });

  it('10) handles split multi-instance cm_stock ([non-empty, empty], [empty, non-empty], [empty, empty]) in RelatesFeed E2E', async () => {
    const cardNonEmptyThenEmpty = makeMessageField(1, [
      makeVarintField(1, 1),
      makeBytesField(11, new Uint8Array([0x0a, 0x03, 0x63, 0x6d, 0x31])),
      makeBytesField(11, new Uint8Array(0)),
      makeStringField(2, 'ad-1'),
    ]);
    const cardEmptyThenNonEmpty = makeMessageField(1, [
      makeVarintField(1, 1),
      makeBytesField(11, new Uint8Array(0)),
      makeBytesField(11, new Uint8Array([0x0a, 0x03, 0x63, 0x6d, 0x32])),
      makeStringField(2, 'ad-2'),
    ]);
    const cardEmptyEmpty = makeMessageField(1, [
      makeVarintField(1, 1),
      makeBytesField(11, new Uint8Array(0)),
      makeBytesField(11, new Uint8Array(0)),
      makeStringField(2, 'normal-empty-empty'),
    ]);
    const cardNormal = makeMessageField(1, [
      makeVarintField(1, 1),
      makeStringField(2, 'normal-clean'),
    ]);

    const res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/RelatesFeed' },
      response: {
        status: 200,
        body: wrapGrpcFrame(
          encodeFields([cardNonEmptyThenEmpty, cardEmptyThenNonEmpty, cardEmptyEmpty, cardNormal]),
          1
        ),
      },
      argument: { removePauseAd: true, logLevel: 'off' },
    });

    const outFrame = unwrapGrpcFrame(res.doneResult.body, 200)!;
    expect(outFrame.compressedFlag).toBe(1);
    const remaining = decodeFields(outFrame.payload);
    expect(remaining).toHaveLength(2);
    const titles = remaining.map((f) => getLastString(decodeFields(f.bytes!), 2));
    expect(titles).toEqual(['normal-empty-empty', 'normal-clean']);
  });

  it('passes through cleanly on HTTP 500, 0-byte body, or disabled switch', async () => {
    const r500 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.splash.v1.Splash/List' },
      response: { status: 500, body: new Uint8Array([0, 0, 0, 0, 0]) },
    });
    expect(r500.doneResult).toEqual({});

    const rEmpty = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.splash.v1.Splash/List' },
      response: { status: 200, body: new Uint8Array(0) },
    });
    expect(rEmpty.doneResult).toEqual({});

    const rDisabled = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.splash.v1.Splash/List' },
      response: { status: 200, body: wrapGrpcFrame(encodeFields([makeStringField(1, 'ad')]), 0) },
      argument: { removeSplashAd: false },
    });
    expect(rDisabled.doneResult).toEqual({});
  });

  it('11) CDN auto-optimization E2E across PlayViewUnite, legacy/PGC PlayView gRPC, and JSON playurl with cache hit & fallback preservation', async () => {
    const sampleUposHw =
      'https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig1';
    const sampleMcdn =
      'https://xy111.mcdn.bilivideo.cn:4483/v1/resource/30808542485-1-100047.m4s?os=mcdn&sign=m1';
    const samplePcdn =
      'https://edge.szbdyd.com/v1/resource/30808542485-1-100047.m4s?os=pcdn&sign=p1';

    const playViewUnitePayload = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [
            makeStringField(1, sampleMcdn),
            makeStringField(2, sampleUposHw),
            makeStringField(2, samplePcdn),
          ]),
        ]),
        makeMessageField(6, [
          makeVarintField(1, 30280),
          makeStringField(2, samplePcdn),
          makeStringField(3, sampleUposHw),
        ]),
      ]),
      makeMessageField(9, [makeVarintField(1, 1), makeBytesField(2, new Uint8Array([9]))]), // prompt_bar
    ]);

    const sharedStore = new Map<string, string>();
    // 1st call: auto-probes candidate mirrors, picks mirrorali (206), caches in $persistentStore,
    // removes prompt_bar AND swaps base_url to mirrorali while preserving original UPOS + MCDN/PCDN fallbacks!
    const res1 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      store: sharedStore,
      nowMs: 5_000_000,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: { status: 200, body: wrapGrpcFrame(playViewUnitePayload, 1) },
      argument: {
        removePauseAd: true,
        enableCdnOptimize: true,
        cdnPreference: 'auto',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
      httpMock: (call) => {
        if (call.url.includes('upos-sz-mirrorali.bilivideo.com')) {
          return { status: 206, body: '' };
        }
        return { status: 403, body: 'Forbidden' };
      },
    });
    expect(res1.httpCalls.length).toBeGreaterThan(0);
    expect(sharedStore.get('bili:cdn:best:v1')).toContain('upos-sz-mirrorali.bilivideo.com');

    const out1 = unwrapGrpcFrame(res1.doneResult.body, 200)!;
    expect(out1.compressedFlag).toBe(1);
    const root1 = decodeFields(out1.payload);
    // prompt_bar removed
    expect(hasField(decodeFields(getLastBytes(root1, 9)!), 2)).toBe(false);
    // Video base_url upgraded to optimal upos-sz-mirrorali, backups keep original UPOS + MCDN + PCDN
    const vod1 = decodeFields(getLastBytes(root1, 1)!);
    const dv1 = decodeFields(getLastBytes(decodeFields(getLastBytes(vod1, 5)!), 2)!);
    expect(getLastString(dv1, 1)).toBe(
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/30808542485-1-100047.m4s?e=abc&os=hwbv&upsig=sig1'
    );
    const dvBackups1 = dv1.filter((f) => f.fieldNumber === 2).map((f) => getLastString([f], 2));
    expect(dvBackups1).toEqual([sampleUposHw, sampleMcdn, samplePcdn]);

    // 2nd call (PGC PlayView gRPC, within 30m TTL): hits cache with 0 HTTP calls!
    const pgcPayload = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, samplePcdn), makeStringField(2, sampleUposHw)]),
        ]),
      ]),
    ]);
    const res2 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      store: sharedStore,
      nowMs: 5_060_000,
      request: { url: 'https://grpc.biliapi.net/bilibili.pgc.gateway.player.v2.PlayURL/PlayView' },
      response: { status: 200, body: wrapGrpcFrame(pgcPayload, 0) },
      argument: { enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtl: '30', logLevel: 'off' },
    });
    expect(res2.httpCalls).toHaveLength(0);
    const pgcVod = decodeFields(getLastBytes(decodeFields(unwrapGrpcFrame(res2.doneResult.body, 200)!.payload), 1)!);
    const pgcDv = decodeFields(getLastBytes(decodeFields(getLastBytes(pgcVod, 5)!), 2)!);
    expect(getLastString(pgcDv, 1)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');

    // 3rd call (JSON /x/player/wbi/playurl): uses same cache with 0 HTTP calls!
    const jsonRes = await runInLoonVm({
      script: JSON_BUNDLE,
      store: sharedStore,
      nowMs: 5_120_000,
      request: { url: 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Yo3sz6EbG&cid=30808542485' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            dash: {
              video: [{ id: 80, baseUrl: sampleMcdn, backupUrl: [sampleUposHw] }],
              audio: [{ id: 30280, baseUrl: samplePcdn, backupUrl: [sampleUposHw] }],
            },
          },
        }),
      },
      argument: { enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtl: '30', logLevel: 'off' },
    });
    expect(jsonRes.httpCalls).toHaveLength(0);
    const parsedJson = JSON.parse(jsonRes.doneResult.body as string);
    expect(parsedJson.data.dash.video[0].baseUrl).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    expect(parsedJson.data.dash.video[0].backupUrl).toEqual([sampleUposHw, sampleMcdn]);
  });

  it('12) DmSegMobile non-loss E2E: preserves 3,000 danmaku + headers (Content-Length & HTTP gzip) + seek pull_mode=1 across built bundles', async () => {
    const aid = 114782732553975n;
    const cid = 30808542485n;
    const sharedStore = new Map<string, string>();
    const bsbMock = () => ({
      status: 200,
      body: JSON.stringify([
        { actionType: 'skip', category: 'sponsor', segment: [30, 50], cid: cid.toString(), videoDuration: 420 },
        { actionType: 'skip', category: 'selfpromo', segment: [370, 400], cid: cid.toString(), videoDuration: 420 },
      ]),
    });

    // Build realistic 3,000-danmaku DmSegMobileReply + trailing fields 4 & 5 + unknown field 999
    const origCount = 3000;
    const elems = [];
    for (let i = 0; i < origCount; i += 1) {
      const id = 1882977440000000000n + BigInt(i);
      elems.push(
        makeMessageField(1, [
          makeVarintField(1, id),
          makeVarintField(2, (i * 100) % 350000),
          makeVarintField(3, 1),
          makeVarintField(4, 25),
          makeVarintField(5, 16777215),
          makeStringField(6, '9bdfb85c'),
          makeStringField(7, `原弹幕_${i}_🎉`),
          makeVarintField(8, 1751559602),
          makeVarintField(9, 10),
          makeStringField(12, id.toString()),
          makeVarintField(13, 1048576),
          makeVarintField(25, 1),
          makeVarintField(26, cid),
          makeVarintField(27, 1),
        ])
      );
    }
    const replyPayload = encodeFields([
      ...elems,
      makeBytesField(4, new Uint8Array([0x00, 0xc0, 0xfc, 0x15])),
      makeMessageField(5, [makeVarintField(1, 60001)]),
      makeBytesField(999, new Uint8Array([0xbe, 0xef])),
    ]);

    // Case A: Raw HTTP-level Content-Encoding: gzip + Content-Length header
    const grpcUncompressed = wrapGrpcFrame(replyPayload, 0);
    const httpGzippedBody = gzipSync(grpcUncompressed);
    const traceA = 'trace-dm-nonloss-httpgz-1';
    const dmReqSeg1 = wrapGrpcFrame(
      encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1n), makeVarintField(4, 1n)]),
      0
    );
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      store: sharedStore,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: dmReqSeg1,
        headers: { 'x-bili-trace-id': traceA },
      },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, logLevel: 'off' },
      httpMock: bsbMock,
    });
    const resA = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      store: sharedStore,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        headers: { 'x-bili-trace-id': traceA },
      },
      response: {
        status: 200,
        headers: {
          'content-type': 'application/grpc',
          'content-encoding': 'gzip',
          'content-length': String(httpGzippedBody.byteLength),
        },
        body: httpGzippedBody,
      },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, bsbNotify: false, logLevel: 'off' },
      httpMock: bsbMock,
    });
    const outBodyA = resA.doneResult.body as Uint8Array;
    const outHeadersA = resA.doneResult.headers as Record<string, string>;
    expect(outHeadersA['content-encoding']).toBeUndefined();
    expect(outHeadersA['content-length']).toBe(String(outBodyA.byteLength));
    const fieldsA = decodeFields(unwrapGrpcFrame(outBodyA, 200)!.payload);
    expect(fieldsA.filter((f) => f.fieldNumber === 1)).toHaveLength(origCount + 3);
    expect(getLastBytes(fieldsA, 999)).toEqual(new Uint8Array([0xbe, 0xef]));

    // Case B: Stale Content-Encoding: gzip on ALREADY-decompressed gRPC body (Loon auto-decompressed scenario)
    const traceB = 'trace-dm-nonloss-stalece-2';
    const dmReqSeg2 = wrapGrpcFrame(
      encodeFields([makeVarintField(1, aid), makeVarintField(2, cid), makeVarintField(3, 1n), makeVarintField(4, 2n)]),
      0
    );
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      store: sharedStore,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: dmReqSeg2,
        headers: { 'x-bili-trace-id': traceB },
      },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, logLevel: 'off' },
      httpMock: bsbMock,
    });
    const seg2Body = wrapGrpcFrame(
      encodeFields([
        makeMessageField(1, [
          makeVarintField(1, 2000001n),
          makeVarintField(2, 365000),
          makeStringField(7, '第二分段原弹幕'),
          makeVarintField(26, cid),
        ]),
      ]),
      1
    );
    const resB = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      store: sharedStore,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        headers: { 'x-bili-trace-id': traceB },
      },
      response: {
        status: 200,
        headers: {
          'content-type': 'application/grpc',
          'Content-Encoding': 'gzip',
          'Content-Length': String(seg2Body.byteLength),
        },
        body: seg2Body,
      },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, bsbNotify: false, logLevel: 'off' },
      httpMock: bsbMock,
    });
    const outBodyB = resB.doneResult.body as Uint8Array;
    const outHeadersB = resB.doneResult.headers as Record<string, string>;
    expect(outHeadersB['Content-Encoding']).toBeUndefined();
    expect(outHeadersB['Content-Length']).toBe(String(outBodyB.byteLength));
    const elemsB = decodeFields(unwrapGrpcFrame(outBodyB, 200)!.payload).filter((f) => f.fieldNumber === 1);
    expect(elemsB).toHaveLength(1 + 3); // 1 original + 3 airborne reminders (370s, 376s, 382s)
    expect(getLastString(decodeFields(elemsB[0]!.bytes!), 7)).toBe('第二分段原弹幕');

    // Case C: Seek range pull (pull_mode=1, ps=380000, pe=410000) via trace correlation (no $request.body in response)
    const traceC = 'trace-dm-seek-pullmode-3';
    const seekReq = wrapGrpcFrame(
      encodeFields([
        makeVarintField(1, aid),
        makeVarintField(2, cid),
        makeVarintField(3, 1n),
        makeVarintField(4, 0n),
        makeVarintField(6, 380000n),
        makeVarintField(7, 410000n),
        makeVarintField(8, 1n),
      ]),
      0
    );
    await runInLoonVm({
      script: REQUEST_BUNDLE,
      store: sharedStore,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        body: seekReq,
        headers: { 'x-bili-trace-id': traceC },
      },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, logLevel: 'off' },
      httpMock: bsbMock,
    });
    const resC = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      store: sharedStore,
      request: {
        url: 'https://grpc.biliapi.net/bilibili.community.service.dm.v1.DM/DmSegMobile',
        headers: { 'x-bili-trace-id': traceC },
      },
      response: {
        status: 200,
        body: wrapGrpcFrame(
          encodeFields([
            makeMessageField(1, [
              makeVarintField(1, 3000001n),
              makeVarintField(2, 385000),
              makeStringField(7, '区间拉取原弹幕'),
              makeVarintField(26, cid),
            ]),
          ]),
          0
        ),
      },
      argument: { enableSponsorBlock: true, bsbDanmakuHint: true, bsbNotify: false, logLevel: 'off' },
      httpMock: bsbMock,
    });
    // Standard HTTP/2 gRPC without Content-Length/Content-Encoding -> headers NOT unnecessarily added
    expect(resC.doneResult.headers).toBeUndefined();
    const elemsC = decodeFields(unwrapGrpcFrame(resC.doneResult.body, 200)!.payload).filter((f) => f.fieldNumber === 1);
    // Only 382000ms falls inside [380000, 410000)! (370s & 376s excluded, 30s..42s excluded)
    expect(elemsC).toHaveLength(1 + 1);
    expect(getLastString(decodeFields(elemsC[0]!.bytes!), 7)).toBe('区间拉取原弹幕');
    expect(Number(getLastVarint(decodeFields(elemsC[1]!.bytes!), 2))).toBe(382000);
  });

  it('13) P2-1/P2-2/P2-3/P2-4 CDN optimizer E2E regressions against built dist/bilibili.response.js and dist/bilibili.json.js', async () => {
    const cosA =
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/85/24/30808542485/videoA.m4s?e=aaa&os=cosbv&upsig=sigA';
    const hwB =
      'https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/85/24/30808542485/videoB.m4s?e=bbb&os=hwbv&upsig=sigB';
    const mcdn =
      'https://xy111.mcdn.bilivideo.cn:4483/v1/resource/30808542485.m4s?os=mcdn&sign=m1';
    const pcdn =
      'https://edge.szbdyd.com/v1/resource/30808542485.m4s?os=pcdn&sign=p1';
    const bcache =
      'https://cn-gdgz-cu-01-01.bilivideo.com/upgcxcode/85/24/30808542485/videoB.m4s?os=bcache&sign=bc1';

    // P2-1 E2E: Split singular DashVideo inside one Stream (instance 1: cos base_url A; instance 2: hw backup_url B)
    // under manual cdnPreference='cos' -> must preserve original cosA as primary base_url (NEVER overwritten by cos(hwB))!
    const splitSingularPayload = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, cosA)]),
          makeMessageField(2, [makeStringField(2, hwB)]),
        ]),
      ]),
    ]);
    const p21Res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: { status: 200, body: wrapGrpcFrame(splitSingularPayload, 0) },
      argument: {
        removePauseAd: false,
        enableCdnOptimize: true,
        cdnPreference: 'cos',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
    });
    const p21Vod = decodeFields(
      getLastBytes(decodeFields(unwrapGrpcFrame(p21Res.doneResult.body, 200)!.payload), 1)!
    );
    const p21Stream = decodeFields(getLastBytes(p21Vod, 5)!);
    expect(p21Stream.filter((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_BYTES)).toHaveLength(1);
    const p21Dv = decodeFields(getLastBytes(p21Stream, 2)!);
    expect(getLastString(p21Dv, 1)).toBe(cosA);
    const p21Backups = p21Dv
      .filter((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_BYTES)
      .map((f) => getLastString([f], 2));
    expect(p21Backups).toEqual([
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/85/24/30808542485/videoA.m4s?e=aaa&os=cosbv&upsig=sigA',
      hwB,
    ]);

    // P2-2 E2E: JSON playurl with simultaneous backupUrl=[M] & backup_url=[B], empty backupUrl=[] & backup_url=[B],
    // and distinct baseUrl / base_url aliases -> ALL original URLs preserved across both backup aliases!
    const p22JsonRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Yo3sz6EbG&cid=30808542485' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            dash: {
              video: [
                {
                  id: 80,
                  baseUrl: mcdn,
                  base_url: pcdn,
                  backupUrl: [bcache],
                  backup_url: [hwB],
                },
              ],
              audio: [
                {
                  id: 30280,
                  baseUrl: mcdn,
                  backupUrl: [],
                  backup_url: [cosA],
                },
              ],
            },
          },
        }),
      },
      argument: {
        enableCdnOptimize: true,
        cdnPreference: 'ali',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
    });
    const p22Parsed = JSON.parse(p22JsonRes.doneResult.body as string);
    const p22Vid = p22Parsed.data.dash.video[0];
    expect(p22Vid.baseUrl).toBe(
      'https://upos-sz-mirrorali.bilivideo.com/upgcxcode/85/24/30808542485/videoB.m4s?e=bbb&os=hwbv&upsig=sigB'
    );
    expect(p22Vid.base_url).toBe(p22Vid.baseUrl);
    expect(p22Vid.backupUrl).toEqual([
      'https://upos-sz-mirroralib.bilivideo.com/upgcxcode/85/24/30808542485/videoB.m4s?e=bbb&os=hwbv&upsig=sigB',
      hwB,
      bcache,
      mcdn,
      pcdn,
    ]);
    expect(p22Vid.backup_url).toEqual(p22Vid.backupUrl);
    const p22Aud = p22Parsed.data.dash.audio[0];
    expect(p22Aud.baseUrl).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');
    expect(p22Aud.backupUrl).toEqual([
      'https://upos-sz-mirroralib.bilivideo.com/upgcxcode/85/24/30808542485/videoA.m4s?e=aaa&os=cosbv&upsig=sigA',
      cosA,
      mcdn,
    ]);
    expect(p22Aud.backup_url).toEqual(p22Aud.backupUrl);

    // P2-3 E2E: DashVideo containing same-field-number unknown fields with wireType !== 2
    // (08 47 = field 1 varint 0x47, 15 01 02 03 04 = field 2 fixed32) MUST survive URL rewriting!
    const fixed32 = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const p23Payload = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [
            makeVarintField(1, 0x47n),
            makeStringField(1, mcdn),
            makeFixed32Field(2, fixed32),
            makeStringField(2, hwB),
          ]),
        ]),
      ]),
    ]);
    const p23Res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playurl.v1.PlayURL/PlayView' },
      response: { status: 200, body: wrapGrpcFrame(p23Payload, 0) },
      argument: {
        removePauseAd: false,
        enableCdnOptimize: true,
        cdnPreference: 'ali',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
    });
    const p23Vod = decodeFields(
      getLastBytes(decodeFields(unwrapGrpcFrame(p23Res.doneResult.body, 200)!.payload), 1)!
    );
    const p23Dv = decodeFields(getLastBytes(decodeFields(getLastBytes(p23Vod, 5)!), 2)!);
    expect(getLastVarint(p23Dv, 1)).toBe(0x47n);
    expect(getLastFixed32(p23Dv, 2)).toEqual(fixed32);
    expect(p23Dv.some((f) => f.fieldNumber === 1 && f.wireType === WIRE_TYPE_VARINT)).toBe(true);
    expect(p23Dv.some((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_FIXED32)).toBe(true);
    expect(getLastString(p23Dv, 1)).toContain('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/');

    // P2-4 E2E: SegmentVideo.ResponseUrl-only PlayViewUnite payload (NO DashVideo / DashAudio)
    // MUST sample the real /upgcxcode/ URL and probe with Range: bytes=0-0 (NOT root `/`)!
    // If real media path returns 403 on every candidate while root `/` would have returned 959,
    // auto-probe MUST reject all candidates and enter failure cooldown instead of falsely caching!
    const segOnlyPayload = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(3, [
            makeMessageField(1, [
              makeVarintField(1, 1),
              makeStringField(4, mcdn),
              makeStringField(5, hwB),
            ]),
          ]),
        ]),
      ]),
    ]);
    const segStore = new Map<string, string>();
    const p24Res = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      store: segStore,
      nowMs: 8_000_000,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: { status: 200, body: wrapGrpcFrame(segOnlyPayload, 0) },
      argument: {
        removePauseAd: false,
        enableCdnOptimize: true,
        cdnPreference: 'auto',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
      httpMock: (call) => {
        // Real /upgcxcode/ Range probe returns 403, whereas root `/` would return 959!
        if (call.url.includes('/upgcxcode/')) {
          return { status: 403, body: 'Forbidden' };
        }
        return { status: 959, body: '' };
      },
    });
    // Every probe call MUST have targeted the real /upgcxcode/ path with Range: bytes=0-0
    expect(p24Res.httpCalls.length).toBe(8);
    expect(p24Res.httpCalls.every((c) => c.url.includes('/upgcxcode/85/24/30808542485/videoB.m4s'))).toBe(
      true
    );
    expect(p24Res.httpCalls.every((c) => c.headers?.Range === 'bytes=0-0')).toBe(true);
    // Because real media path returned 403, cache records cooldown (NOT a bogus bestHost!)
    const segCacheObj = JSON.parse(segStore.get('bili:cdn:best:v1')!) as {
      bestHost: string;
      cooldownUntil?: number;
    };
    expect(segCacheObj.bestHost).toBe('');
    expect(segCacheObj.cooldownUntil).toBeGreaterThan(8_000_000);
    // Static tier fallback STILL safely promotes original hwB over mcdn without fabricating an untested host!
    const p24Vod = decodeFields(
      getLastBytes(decodeFields(unwrapGrpcFrame(p24Res.doneResult.body, 200)!.payload), 1)!
    );
    const p24RespUrl = decodeFields(
      getLastBytes(decodeFields(getLastBytes(decodeFields(getLastBytes(p24Vod, 5)!), 3)!), 1)!
    );
    expect(getLastString(p24RespUrl, 4)).toBe(hwB);
    const p24Backups = p24RespUrl
      .filter((f) => f.fieldNumber === 5 && f.wireType === WIRE_TYPE_BYTES)
      .map((f) => getLastString([f], 5));
    expect(p24Backups).toEqual([mcdn]);
  });

  it('14) P2-A/P2-B E2E regressions against built dist/bilibili.response.js & dist/bilibili.json.js (Stream oneof interleaving + JSON missing/empty/null primary keys)', async () => {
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
    const mcdn =
      'https://xy111.mcdn.bilivideo.cn:4483/v1/resource/30808542485.m4s?os=mcdn&sign=m1';
    const pcdn =
      'https://edge.szbdyd.com/v1/resource/30808542485.m4s?os=pcdn&sign=p1';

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
      return { activeTag, merged };
    };

    // P2-A E2E 1: 2(A) -> 3(empty) -> 2(B) under removePauseAd=false, cdnPreference='cos'
    const payload232 = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, uposA)]),
          makeBytesField(3, new Uint8Array(0)),
          makeMessageField(2, [makeStringField(1, mcdn), makeStringField(2, uposB)]),
        ]),
      ]),
    ]);
    const res232 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: { status: 200, body: wrapGrpcFrame(payload232, 0) },
      argument: {
        removePauseAd: false,
        enableCdnOptimize: true,
        cdnPreference: 'cos',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
    });
    const out232 = decodeFinalStreamOneof(
      getLastBytes(
        decodeFields(getLastBytes(decodeFields(unwrapGrpcFrame(res232.doneResult.body, 200)!.payload), 1)!),
        5
      )!
    );
    expect(out232.activeTag).toBe(2);
    expect(getLastString(out232.merged, 1)).toBe(uposCosB);
    expect(
      out232.merged
        .filter((f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_BYTES)
        .map((f) => getLastString([f], 2))
    ).toEqual([
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/20/20/200/streamB.m4s?e=b&os=hwbv&upsig=sigB',
      uposB,
      mcdn,
    ]);

    // P2-A E2E 2: 3(S1) -> 2(D1) -> 3(S2)
    const payload323 = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(3, [makeMessageField(1, [makeStringField(4, uposS1)])]),
          makeMessageField(2, [makeStringField(1, uposA)]),
          makeMessageField(3, [makeMessageField(1, [makeStringField(4, mcdn), makeStringField(5, uposS2)])]),
        ]),
      ]),
    ]);
    const res323 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: { status: 200, body: wrapGrpcFrame(payload323, 0) },
      argument: {
        removePauseAd: false,
        enableCdnOptimize: true,
        cdnPreference: 'cos',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
    });
    const out323 = decodeFinalStreamOneof(
      getLastBytes(
        decodeFields(getLastBytes(decodeFields(unwrapGrpcFrame(res323.doneResult.body, 200)!.payload), 1)!),
        5
      )!
    );
    expect(out323.activeTag).toBe(3);
    const segUrl323 = decodeFields(
      out323.merged.find((f) => f.fieldNumber === 1 && f.wireType === WIRE_TYPE_BYTES)!.bytes!
    );
    expect(getLastString(segUrl323, 4)).toBe(
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/40/40/400/seg2.m4s?e=s2&os=hwbv&upsig=sigS2'
    );

    // P2-A E2E 3: 2(A) -> 3(empty) -> 2(B1: cos) -> 2(B2: hw)
    const payload2322 = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, uposA), makeVarintField(701, 11n)]),
          makeBytesField(3, new Uint8Array(0)),
          makeMessageField(2, [makeStringField(1, uposCosB), makeVarintField(702, 22n)]),
          makeMessageField(2, [makeStringField(2, uposB), makeVarintField(703, 33n)]),
        ]),
      ]),
    ]);
    const res2322 = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: { status: 200, body: wrapGrpcFrame(payload2322, 0) },
      argument: {
        removePauseAd: false,
        enableCdnOptimize: true,
        cdnPreference: 'cos',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
    });
    const out2322 = decodeFinalStreamOneof(
      getLastBytes(
        decodeFields(getLastBytes(decodeFields(unwrapGrpcFrame(res2322.doneResult.body, 200)!.payload), 1)!),
        5
      )!
    );
    expect(out2322.activeTag).toBe(2);
    expect(getLastString(out2322.merged, 1)).toBe(uposCosB);
    expect(getLastVarint(out2322.merged, 701)).toBeUndefined();
    expect(getLastVarint(out2322.merged, 702)).toBe(22n);
    expect(getLastVarint(out2322.merged, 703)).toBe(33n);

    // P2-A E2E 4: Auto-probe MUST NOT sample superseded DashVideo(UPOS_A) cleared by trailing empty SegmentVideo
    const deadUposPayload = encodeFields([
      makeMessageField(1, [
        makeMessageField(5, [
          makeMessageField(2, [makeStringField(1, uposA)]),
          makeBytesField(3, new Uint8Array(0)),
        ]),
      ]),
    ]);
    const deadProbeRes = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      nowMs: 9_000_000,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite' },
      response: { status: 200, body: wrapGrpcFrame(deadUposPayload, 0) },
      argument: {
        removePauseAd: false,
        enableCdnOptimize: true,
        cdnPreference: 'auto',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
      httpMock: () => ({ status: 959, body: '' }),
    });
    expect(deadProbeRes.httpCalls.length).toBe(8);
    expect(deadProbeRes.httpCalls.every((c) => !c.url.includes('streamA.m4s'))).toBe(true);

    // P2-B E2E 1: JSON missing primary keys (`backup_url: [U]` only) under auto mode with all Range probes returning 403
    // MUST NOT empty `backup_url` (passes through untouched with all addresses intact)!
    const p2bMissing403 = await runInLoonVm({
      script: JSON_BUNDLE,
      nowMs: 9_100_000,
      request: { url: 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Yo3sz6EbG&cid=30808542485' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            dash: {
              audio: [{ id: 30280, backup_url: [uposB] }],
              dolby: { audio: [{ id: 30250, backup_url: [uposA] }] },
              flac: { audio: { id: 30251, backup_url: [uposB] } },
            },
            durl: [{ order: 1, backup_url: [mcdn] }],
          },
        }),
      },
      argument: {
        enableCdnOptimize: true,
        cdnPreference: 'auto',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
      httpMock: () => ({ status: 403, body: 'Forbidden' }),
    });
    // No mutation needed because backup_url already holds the single untouched URL -> safeDone({})!
    expect(p2bMissing403.doneResult).toEqual({});

    // P2-B E2E 2: JSON missing primary keys + empty "" primary + null primary + pure MCDN under preference='cos'
    const p2bCos = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Yo3sz6EbG&cid=30808542485' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            dash: {
              audio: [{ id: 30280, backup_url: [uposB] }],
              dolby: { audio: [{ id: 30250, base_url: '', backup_url: [uposB] }] },
              flac: { audio: { id: 30251, base_url: null, backup_url: [uposB] } },
            },
            durl: [
              { order: 1, backup_url: [mcdn] },
              { order: 2, url: mcdn, backup_url: [pcdn] },
            ],
          },
        }),
      },
      argument: {
        enableCdnOptimize: true,
        cdnPreference: 'cos',
        cdnCacheTtl: '30',
        logLevel: 'off',
      },
    });
    const p2bParsed = JSON.parse(p2bCos.doneResult.body as string);
    // audio (no primary key): full ordered list written to backup_url (preferred + backup + original!)
    expect(p2bParsed.data.dash.audio[0].base_url).toBeUndefined();
    expect(p2bParsed.data.dash.audio[0].backup_url).toEqual([
      uposCosB,
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/20/20/200/streamB.m4s?e=b&os=hwbv&upsig=sigB',
      uposB,
    ]);
    // dolby (base_url: ""): base_url receives valid non-empty URL, backups keep remaining
    expect(p2bParsed.data.dash.dolby.audio[0].base_url).toBe(uposCosB);
    expect(p2bParsed.data.dash.dolby.audio[0].backup_url).toEqual([
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/20/20/200/streamB.m4s?e=b&os=hwbv&upsig=sigB',
      uposB,
    ]);
    // flac (base_url: null): base_url receives valid non-empty URL, backups keep remaining
    expect(p2bParsed.data.dash.flac.audio.base_url).toBe(uposCosB);
    expect(p2bParsed.data.dash.flac.audio.backup_url).toEqual([
      'https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/20/20/200/streamB.m4s?e=b&os=hwbv&upsig=sigB',
      uposB,
    ]);
    // durl pure MCDN (missing primary key AND with primary key): neither loses any URL!
    expect(p2bParsed.data.durl[0].backup_url).toEqual([mcdn]);
    expect(p2bParsed.data.durl[1].url).toBe(mcdn);
    expect(p2bParsed.data.durl[1].backup_url).toEqual([pcdn]);
  });

  it('15) Upstream sync E2E: iPad OGV TIP_V2/era banners, PGC season promo-only strip, AIRelateAsync AsyncModule, and CDN 302/Location + auto-redirect=false rescue', async () => {
    // 1) iPad OGV /ogv/page/v2/bangumi removes TIP_V2, era promo banners, and drops empty BANNER container
    const ogvRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://api.bilibili.com/ogv/page/v2/bangumi?mobi_app=ipad' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            modules: [
              { type: 'TIP_V2', title: 'Paid VIP banner' },
              {
                type: 'BANNER',
                module_data: {
                  items: [
                    { title: 'Organic Bangumi', url: 'https://www.bilibili.com/bangumi/play/ss1' },
                    { title: 'Era Promo', url: 'https://www.bilibili.com/blackboard/era/ad123' },
                  ],
                },
              },
              {
                type: 'BANNER',
                module_data: {
                  items: [{ title: 'Era Only', url: 'https://www.bilibili.com/blackboard/era/only1' }],
                },
              },
            ],
          },
        }),
      },
      argument: { removeFeedAd: true, logLevel: 'off' },
    });
    const ogvJson = JSON.parse(ogvRes.doneResult.body as string);
    expect(ogvJson.data.modules).toHaveLength(1);
    expect(ogvJson.data.modules[0].module_data.items).toEqual([
      { title: 'Organic Bangumi', url: 'https://www.bilibili.com/bangumi/play/ss1' },
    ]);

    // 2) /pgc/view/v2/app/season strips ONLY promotional fields inside data.payment and preserves purchase/ticket structures
    const seasonRes = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://api.bilibili.com/pgc/view/v2/app/season?season_id=999' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            season_id: 999,
            payment: {
              price: '6.0',
              pay_type: { allow_ticket: 1, allow_pack: 1 },
              pay_pack: { id: 10, title: '打包购买' },
              dialog: { title: '使用观影券' },
              vip_promotion: '开通大会员免费看',
              vip_first_promotion: '首月特惠',
            },
          },
        }),
      },
      argument: { removePauseAd: true, logLevel: 'off' },
    });
    const seasonJson = JSON.parse(seasonRes.doneResult.body as string);
    expect(seasonJson.data.season_id).toBe(999);
    expect(seasonJson.data.payment).toEqual({
      price: '6.0',
      pay_type: { allow_ticket: 1, allow_pack: 1 },
      pay_pack: { id: 10, title: '打包购买' },
      dialog: { title: '使用观影券' },
    });

    // Negative check: season with only purchase/ticket payment fields passes through untouched
    const seasonLegitOnly = await runInLoonVm({
      script: JSON_BUNDLE,
      request: { url: 'https://api.bilibili.com/pgc/view/v2/app/season?season_id=1000' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            season_id: 1000,
            payment: { price: '12.0', pay_type: { allow_ticket: 1 }, dialog: { title: '购买正片' } },
          },
        }),
      },
      argument: { removePauseAd: true, logLevel: 'off' },
    });
    expect(seasonLegitOnly.doneResult).toEqual({});

    // 3) AIRelateAsync real AsyncModule { repeated Module modules = 1 } drops MERCHANDISE & ad cards
    const asyncPayload = encodeFields([
      makeBytesField(1, new Uint8Array([0x01])),
      makeMessageField(2, [
        makeMessageField(1, [makeVarintField(1, 55)]), // MERCHANDISE
        makeMessageField(1, [
          makeVarintField(1, 28),
          makeMessageField(22, [
            makeMessageField(1, [makeVarintField(1, 1)]), // AV
            makeMessageField(1, [makeVarintField(1, 5)]), // CM_TYPE
          ]),
        ]),
      ]),
    ]);
    const aiE2e = await runInLoonVm({
      script: RESPONSE_BUNDLE,
      request: { url: 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/AIRelateAsync' },
      response: { status: 200, body: wrapGrpcFrame(asyncPayload, 0) },
      argument: { removePauseAd: true, logLevel: 'off' },
    });
    const aiOutRoot = decodeFields(unwrapGrpcFrame(aiE2e.doneResult.body, 200)!.payload);
    expect(hasField(aiOutRoot, 1)).toBe(false);
    const aiOutAsyncMod = decodeFields(getLastBytes(aiOutRoot, 2)!);
    expect(aiOutAsyncMod.filter((f) => f.fieldNumber === 1)).toHaveLength(1);

    // 4) Stale mirrorhw cache is invalidated; every probe passes 'auto-redirect': false;
    //    302 AND 200+Location responses are rejected; string '206' is normalized and rescues mirrorhw -> mirrorhwb
    const mirrorHwUrl =
      'https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/85/24/30808542485/vid.m4s?e=abc&os=hwbv&upsig=sig1';
    const newPcdnUrl = 'https://zz12.yirujs.com/v1/resource/vid.m4s?os=pcdn&sign=x1';
    const store = new Map<string, string>([
      [
        'bili:cdn:best:v1',
        JSON.stringify({
          bestHost: 'upos-sz-mirrorhw.bilivideo.com',
          rankedHosts: ['upos-sz-mirrorhw.bilivideo.com'],
          latencies: { 'upos-sz-mirrorhw.bilivideo.com': 15 },
          ts: 9_000_000,
        }),
      ],
    ]);
    const cdnRescue = await runInLoonVm({
      script: JSON_BUNDLE,
      store,
      nowMs: 9_005_000,
      request: { url: 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Yo3sz6EbG&cid=30808542485' },
      response: {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            dash: {
              video: [{ id: 80, baseUrl: newPcdnUrl, backupUrl: [mirrorHwUrl] }],
            },
          },
        }),
      },
      argument: { enableCdnOptimize: true, cdnPreference: 'auto', cdnCacheTtl: '30', logLevel: 'off' },
      httpMock: (call) => {
        // Ensure mirrorhw is NEVER probed; simulate 302 on mirror08c, 200+Location on mirror08h, and string '206' on mirrorhwb
        if (call.url.includes('upos-sz-mirror08c.bilivideo.com')) {
          return { status: '302', headers: { Location: 'https://zz12.yirujs.com/' }, body: '' };
        }
        if (call.url.includes('upos-sz-mirror08h.bilivideo.com')) {
          return { status: 200, headers: { Location: 'https://zz13.yirujs.com/' }, body: '' };
        }
        if (call.url.includes('upos-sz-mirrorhwb.bilivideo.com')) {
          return { status: '206', body: '' };
        }
        return { status: 403, body: '' };
      },
    });
    expect(cdnRescue.httpCalls.length).toBeGreaterThan(0);
    // P1-1 & P2-2: every CDN probe call explicitly disables Loon auto-redirect
    for (const call of cdnRescue.httpCalls) {
      expect(call['auto-redirect']).toBe(false);
    }
    expect(cdnRescue.httpCalls.some((c) => c.url.includes('upos-sz-mirrorhw.bilivideo.com'))).toBe(false);
    const rescuedJson = JSON.parse(cdnRescue.doneResult.body as string);
    expect(rescuedJson.data.dash.video[0].baseUrl).toBe(
      'https://upos-sz-mirrorhwb.bilivideo.com/upgcxcode/85/24/30808542485/vid.m4s?e=abc&os=hwbv&upsig=sig1'
    );
    // Both 302 (mirror08c) and 200+Location (mirror08h) were rejected -> only mirrorhwb cached!
    expect(store.get('bili:cdn:best:v1')).toContain('upos-sz-mirrorhwb.bilivideo.com');
    expect(store.get('bili:cdn:best:v1')).not.toContain('upos-sz-mirror08c.bilivideo.com');
    expect(store.get('bili:cdn:best:v1')).not.toContain('upos-sz-mirror08h.bilivideo.com');
  });
});
