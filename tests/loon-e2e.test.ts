import { gzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { unwrapGrpcFrame, wrapGrpcFrame } from '../src/proto/grpc.js';
import {
  decodeFields,
  encodeFields,
  getLastBytes,
  getLastString,
  getLastVarint,
  hasField,
  makeBytesField,
  makeMessageField,
  makeStringField,
  makeVarintField,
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
}

interface LoonVmRunOptions {
  script: string;
  request: { url: string; body?: string | Uint8Array; headers?: Record<string, string> };
  response?: { status?: number; body?: string | Uint8Array; headers?: Record<string, string> };
  argument?: unknown;
  store?: Map<string, string>;
  failStringWrites?: boolean;
  nowMs?: number;
  httpMock?: (opts: MockHttpCall) => { status: number; body: string; error?: string };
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
          cb: (err: unknown, resp: { status: number; headers: Record<string, string> }, data: string) => void
        ) => {
          const call: MockHttpCall = typeof opts === 'string' ? { url: opts } : opts;
          httpCalls.push(call);
          const mockRes = options.httpMock
            ? options.httpMock(call)
            : { status: 404, body: 'Not Found' };
          queueMicrotask(() => {
            cb(mockRes.error ?? null, { status: mockRes.status, headers: {} }, mockRes.body);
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
      'https://grpc.biliapi.net/bilibili.app.show.v1.Popular/Index',
      'https://grpc.biliapi.net/bilibili.app.show.popular.v1.Popular/Index',
      'https://grpc.biliapi.net/bilibili.app.dynamic.v2.Dynamic/DynAll',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/PlayPause',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewEndPage',
      'https://grpc.biliapi.net/bilibili.app.view.v1.View/TFInfo',
      'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/View',
      'https://grpc.biliapi.net/bilibili.app.view.v1.View/View',
      'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite',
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
    expect(respRun.notifications[0]?.content).toContain('00:45');
    expect(respRun.notifications[0]?.content).toContain('01:32');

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
      { from: 45, to: 93, content: '空降助手 · 赞助片段' },
      { from: 93, to: 410, content: '正片' },
      { from: 410, to: 440, content: '空降助手 · 自我推广' },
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
    expect(getLastVarint(elemFields, 9)).toBe(10n); // weight = 10
    expect(getLastVarint(elemFields, 13)).toBe(1048576n); // attr = 1 << 20
    expect(getLastString(elemFields, 10)).toBe('airborne:92200');
    expect(getLastVarint(elemFields, 2)).toBe(45400n);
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
      { from: 10, to: 20, content: '空降助手 · 赞助片段' },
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
      { from: 55, to: 75, content: '空降助手 · 赞助片段' },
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
      { from: 200, to: 220, content: '空降助手 · 赞助片段' },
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
      { from: 200, to: 220, content: '空降助手 · 赞助片段' },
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
      { from: 55, to: 75, content: '空降助手 · 赞助片段' },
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
      { from: 10, to: 22, content: '空降助手 · 赞助片段' },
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
        { from: 30, to: 46, content: '空降助手 · 赞助片段' },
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
        { from: 30, to: 46, content: '空降助手 · 赞助片段' },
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
      const arr = JSON.parse(store.get(k)!) as unknown[];
      expect(arr.length).toBeLessThanOrEqual(2);
      liveRecords += arr.length;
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
    const remainingArr = JSON.parse(store.get(traceKeysAfterExpiry[0]!)!) as Array<Record<string, unknown>>;
    expect(remainingArr).toHaveLength(1);
    expect(remainingArr[0]?.k).toBe('view_progress:e2e-fresh-0001');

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
});
