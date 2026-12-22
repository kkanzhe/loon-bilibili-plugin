import { describe, expect, it } from 'vitest';
import { DEFAULT_BSB_SERVER, parseArguments } from '../src/loon/runtime.js';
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
import { handleReplyJson, handleReplyMainListGrpc, hasCommercialUrl } from '../src/handlers/comment.js';
import {
  handleCommercialMaterialEmptyJson,
  handleDynamicGrpc,
  handleFeedIndexJson,
  handleFeedStoryJson,
  handlePgcActivityMaterialJson,
  handlePgcChannelJson,
  handlePopularGrpc,
} from '../src/handlers/feed.js';
import {
  handleDmViewGrpc,
  handleLegacyRelatesFeedGrpc,
  handleLegacyViewGrpc,
  handlePgcSeasonJson,
  handlePlayViewUniteGrpc,
  handleViewUniteAIRelateAsyncGrpc,
  handleViewUniteRelatesFeedGrpc,
  handleViewUniteViewGrpc,
} from '../src/handlers/player.js';
import { handleSplashJson } from '../src/handlers/splash.js';
import {
  consumeTraceIdentity,
  decodeDmSegMobileReq,
  decodeViewProgressReq,
  extractUrlPathname,
  extractValidTraceId,
  handleSponsorBlockResponse,
  makeTraceStorageKey,
  recordTraceIdentity,
  TRACE_SLOT_COUNT,
  TRACE_SLOT_PREFIX,
} from '../src/handlers/sponsorblock.js';
import { createLogger, DEFAULT_CONFIG } from '../src/loon/runtime.js';
import { buildTeenagerModeStatusPayload, handleTeenagerJson } from '../src/handlers/teenager.js';
import { wrapGrpcFrame } from '../src/proto/grpc.js';
import {
  buildSkipSegmentsUrl,
  normalizeBsbServer,
  parseAndMergeSegments,
} from '../src/sponsorblock/client.js';
import {
  CATEGORY_META,
  DEFAULT_CATEGORY_META,
  getCategoryChapterLabel,
  getCategoryDanmakuColor,
  getCategoryMeta,
  injectDmSegMobile,
  injectLegacyViewProgress,
  injectViewUniteViewProgress,
} from '../src/sponsorblock/injector.js';

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('Runtime argument parsing & SponsorBlock URL normalization', () => {
  it('parses Loon argument={...} object injection, brace string, classic .plugin query string, and undefined', () => {
    const defaults = parseArguments(undefined);
    expect(defaults.removeSplashAd).toBe(true);
    expect(defaults.bsbServer).toBe(DEFAULT_BSB_SERVER);
    expect(defaults.bsbCategories).toEqual([
      'sponsor',
      'selfpromo',
      'intro',
      'outro',
      'interaction',
      'preview',
    ]);
    expect(defaults.bsbReturnJump).toBe(false);

    // Loon runtime object injected by argument={enableSponsorBlock,bsbServer,bsbCategories,bsbDanmakuHint,bsbReturnJump,bsbNotify,logLevel}
    const fromLoonObject = parseArguments({
      enableSponsorBlock: true,
      bsbServer: 'https://bsb.mugendaimewtype.com',
      bsbCategories: 'sponsor,selfpromo,intro',
      bsbDanmakuHint: false,
      bsbReturnJump: true,
      bsbNotify: false,
      logLevel: 'debug',
    });
    expect(fromLoonObject.enableSponsorBlock).toBe(true);
    expect(fromLoonObject.bsbServer).toBe('https://bsb.mugendaimewtype.com');
    expect(fromLoonObject.bsbCategories).toEqual(['sponsor', 'selfpromo', 'intro']);
    expect(fromLoonObject.bsbDanmakuHint).toBe(false);
    expect(fromLoonObject.bsbReturnJump).toBe(true);
    expect(fromLoonObject.bsbNotify).toBe(false);
    expect(fromLoonObject.logLevel).toBe('debug');
    expect(defaults.bsbNotify).toBe(true);

    const fromObj = parseArguments({
      removeSplashAd: false,
      enableSponsorBlock: 'true',
      bsbCategories: 'sponsor,selfpromo',
      logLevel: 'debug',
    });
    expect(fromObj.removeSplashAd).toBe(false);
    expect(fromObj.enableSponsorBlock).toBe(true);
    expect(fromObj.bsbCategories).toEqual(['sponsor', 'selfpromo']);
    expect(fromObj.logLevel).toBe('debug');

    const fromBrace = parseArguments(
      '{removeSplashAd:false,bsbServer:https://bsb.mugendaimewtype.com/,bsbCategories:sponsor,selfpromo,intro,bsbDanmakuHint:true,bsbReturnJump:true,logLevel:info}'
    );
    expect(fromBrace.removeSplashAd).toBe(false);
    expect(fromBrace.bsbServer).toBe('https://bsb.mugendaimewtype.com/');
    expect(fromBrace.bsbCategories).toEqual(['sponsor', 'selfpromo', 'intro']);
    expect(fromBrace.bsbDanmakuHint).toBe(true);
    expect(fromBrace.bsbReturnJump).toBe(true);
    expect(fromBrace.logLevel).toBe('info');

    const fromClassic = parseArguments(
      '[removeFeedAd=0&removeCommentAd=1&bsbCategories=sponsor,outro&bsbReturnJump=1&logLevel=error]'
    );
    expect(fromClassic.removeFeedAd).toBe(false);
    expect(fromClassic.removeCommentAd).toBe(true);
    expect(fromClassic.bsbCategories).toEqual(['sponsor', 'outro']);
    expect(fromClassic.bsbReturnJump).toBe(true);
    expect(fromClassic.logLevel).toBe('error');

    const fromTemplate = parseArguments('{removeSplashAd:${removeSplashAd},bsbServer:${bsbServer}}');
    expect(fromTemplate.removeSplashAd).toBe(true);
    expect(fromTemplate.bsbServer).toBe(DEFAULT_BSB_SERVER);
  });

  it('normalizes bsbServer trailing slashes, bare hosts, and invalid schemes safely', () => {
    expect(normalizeBsbServer('https://bsb.mugendaimewtype.com/')).toBe('https://bsb.mugendaimewtype.com');
    expect(normalizeBsbServer('https://bsb.mugendaimewtype.com///')).toBe('https://bsb.mugendaimewtype.com');
    expect(normalizeBsbServer('bsb.mugendaimewtype.com/')).toBe('https://bsb.mugendaimewtype.com');
    expect(normalizeBsbServer('javascript:alert(1)')).toBe('https://bsb.mugendaimewtype.com');
    expect(normalizeBsbServer('ftp://example.com')).toBe('https://bsb.mugendaimewtype.com');
    expect(normalizeBsbServer('')).toBe('https://bsb.mugendaimewtype.com');

    const url = buildSkipSegmentsUrl('https://bsb.mugendaimewtype.com/', 'BV1Yo3sz6EbG', ['sponsor']);
    expect(url).toBe(
      'https://bsb.mugendaimewtype.com/api/skipSegments?videoID=BV1Yo3sz6EbG&categories=%5B%22sponsor%22%5D'
    );
    expect(url).not.toContain('//api/skipSegments');
  });
});

describe('Teenager popup & Splash handlers', () => {
  it('builds exact 19-byte ModeStatusReply payload', () => {
    const payload = buildTeenagerModeStatusPayload();
    expect(payload.length).toBe(19);
    expect(toHex(payload)).toBe('0a11080212097465656e616765727320002a00');
  });

  it('clears teenager popup in JSON mode/status and teenagers/status', () => {
    const modeJson: Record<string, unknown> = {
      code: 0,
      data: [
        { id: 2, mode: 'teenagers', status: 1, is_forced: 1, must_teen: 1, popup: { title: 'x' }, policy: { interval: 10, use_local_time: true } },
        { id: 1, mode: 'lessons', status: 0 },
      ],
    };
    expect(handleTeenagerJson('https://app.bilibili.com/x/v2/account/mode/status', modeJson)).toBe(true);
    const items = modeJson.data as Array<Record<string, unknown>>;
    expect(items[0]?.status).toBe(0);
    expect(items[0]?.is_forced).toBe(0);
    expect(items[0]?.must_teen).toBe(0);
    expect(items[0]?.policy).toEqual({ interval: 0, use_local_time: false });
    expect(items[0]?.popup).toBeUndefined();

    const teenJson: Record<string, unknown> = {
      code: 0,
      data: { teenagers_status: 1, is_forced: 1, must_teen: 1, show_popup: true, popup: { msg: 'hi' } },
    };
    expect(handleTeenagerJson('https://api.bilibili.com/x/v2/account/teenagers/status', teenJson)).toBe(true);
    expect(teenJson.data).toEqual({
      teenagers_status: 0,
      is_forced: 0,
      must_teen: 0,
      show_popup: false,
      popup: null,
    });
  });

  it('clears splash JSON payloads and sets 1-year intervals', () => {
    const splash: Record<string, unknown> = {
      code: 0,
      data: {
        max_time: 5,
        min_interval: 60,
        pull_interval: 120,
        show: [{ id: 1 }],
        list: [{ id: 2 }],
        event_list: [{ id: 3 }],
        keep_ids: [1, 2],
      },
    };
    expect(handleSplashJson(splash)).toBe(true);
    expect(splash.data).toEqual({
      max_time: 0,
      min_interval: 31536000,
      pull_interval: 31536000,
      show: [],
      list: [],
      event_list: [],
      keep_ids: [],
    });
  });
});

describe('Feed ad handlers (JSON & gRPC)', () => {
  it('filters feed/index ads while keeping normal av and bangumi cards', () => {
    const feed: Record<string, unknown> = {
      code: 0,
      data: {
        items: [
          { title: 'Normal Video', card_goto: 'av', goto: 'av', card_type: 'small_cover_v2' },
          { title: 'Ad Info', card_goto: 'av', ad_info: { creative_id: 1 } },
          { title: 'Banner', card_goto: 'banner', banner_item: [{}] },
          { title: 'CM Stock', card_goto: 'cm_v2', cm_stock: {} },
          { title: 'Bangumi', card_goto: 'bangumi', goto: 'pgc', card_type: 'small_cover_v2' },
          { title: 'VIP Promo', card_goto: 'vip_renew', goto: 'vip' },
        ],
      },
    };
    expect(handleFeedIndexJson(feed)).toBe(true);
    const kept = ((feed.data as Record<string, unknown>).items as Array<Record<string, unknown>>).map(
      (i) => i.title
    );
    expect(kept).toEqual(['Normal Video', 'Bangumi']);
  });

  it('filters story ads and strips commercial overlays on kept story items', () => {
    const story: Record<string, unknown> = {
      code: 0,
      data: {
        items: [
          {
            title: 'Keep Story',
            card_goto: 'vertical_av',
            story_cart_icon: { icon: 'x' },
            free_flow_toast: { text: 'y' },
            game_info: { id: 1 },
            course_info: { id: 2 },
          },
          { title: 'Ad Story 1', card_goto: 'vertical_ad_av' },
          { title: 'Ad Story 2', card_goto: 'vertical_av', ad_info: { id: 9 } },
        ],
      },
    };
    expect(handleFeedStoryJson(story)).toBe(true);
    const items = (story.data as Record<string, unknown>).items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('Keep Story');
    expect(items[0]?.story_cart_icon).toBeUndefined();
    expect(items[0]?.free_flow_toast).toBeUndefined();
    expect(items[0]?.game_info).toBeUndefined();
    expect(items[0]?.course_info).toBeUndefined();
  });

  it('cleans PGC/OGV channel TIP/TIP_V2 & era promo banners, activity popups, and VIP ad materials (JSON)', () => {
    const ogvChannel: Record<string, unknown> = {
      code: 0,
      data: {
        modules: [
          { type: 'TIP', title: 'iPhone VIP tip' },
          { type: 'TIP_V2', title: 'iPad OGV paid tip banner' },
          {
            type: 'BANNER',
            module_data: {
              items: [
                { title: 'Normal anime banner', url: 'https://www.bilibili.com/bangumi/play/ss123' },
                { title: 'Promo era activity', url: 'https://www.bilibili.com/blackboard/era/promo-123.html' },
              ],
            },
          },
          {
            type: 'BANNER',
            module_data: {
              items: [
                { title: 'Only era promo', url: 'https://www.bilibili.com/blackboard/era/only-promo.html' },
              ],
            },
          },
          { type: 'FEED', items: [{ title: 'Season 1' }] },
        ],
      },
    };
    expect(handlePgcChannelJson(ogvChannel)).toBe(true);
    const outMods = (ogvChannel.data as Record<string, unknown>).modules as Array<Record<string, unknown>>;
    // Empty BANNER container after filtering is removed completely!
    expect(outMods.map((m) => m.type)).toEqual(['BANNER', 'FEED']);
    const bannerItems = (outMods[0]!.module_data as Record<string, unknown>).items as Array<
      Record<string, unknown>
    >;
    expect(bannerItems.map((i) => i.title)).toEqual(['Normal anime banner']);
    expect(handlePgcChannelJson(ogvChannel)).toBe(false);

    const activityPopup: Record<string, unknown> = {
      code: 0,
      data: { closeType: 'open', container: [{ id: 1 }], showTime: '2026-12-22' },
    };
    expect(handlePgcActivityMaterialJson(activityPopup)).toBe(true);
    expect(activityPopup.data).toEqual({ closeType: 'close_win', container: [], showTime: '' });
    expect(handlePgcActivityMaterialJson(activityPopup)).toBe(false);

    const vipAds: Record<string, unknown> = { code: 0, message: '0', data: { materials: [{ id: 9 }] } };
    expect(handleCommercialMaterialEmptyJson(vipAds)).toBe(true);
    expect(vipAds).toEqual({ code: -404, message: '-404', data: null });
    expect(handleCommercialMaterialEmptyJson(vipAds)).toBe(false);

    // P1-2: PGC season payment keeps normal purchase/ticket structures while stripping only VIP promotion copy
    const pgcSeasonWithPromo: Record<string, unknown> = {
      code: 0,
      data: {
        season_id: 12345,
        title: 'Test Anime',
        payment: {
          price: '6.0',
          pay_type: { allow_discount: 1, allow_ticket: 1, allow_pack: 1 },
          pay_pack: { id: 77, title: '单点打包' },
          dialog: { title: '付费观看提示', desc: '可使用观影券' },
          vip_promotion: '开通大会员免费看',
          vip_first_promotion: '首月特惠 9 元',
        },
      },
    };
    expect(handlePgcSeasonJson(pgcSeasonWithPromo)).toBe(true);
    expect((pgcSeasonWithPromo.data as Record<string, unknown>).payment).toEqual({
      price: '6.0',
      pay_type: { allow_discount: 1, allow_ticket: 1, allow_pack: 1 },
      pay_pack: { id: 77, title: '单点打包' },
      dialog: { title: '付费观看提示', desc: '可使用观影券' },
    });
    expect(handlePgcSeasonJson(pgcSeasonWithPromo)).toBe(false);

    // Negative check: payment with only normal purchase/ticket fields is left completely untouched
    const pgcSeasonLegitOnly: Record<string, unknown> = {
      code: 0,
      data: {
        season_id: 67890,
        payment: {
          price: '12.0',
          pay_type: { allow_ticket: 1 },
          pay_pack: { id: 88 },
          dialog: { title: '购买正片' },
        },
      },
    };
    expect(handlePgcSeasonJson(pgcSeasonLegitOnly)).toBe(false);
    expect((pgcSeasonLegitOnly.data as Record<string, unknown>).payment).toEqual({
      price: '12.0',
      pay_type: { allow_ticket: 1 },
      pay_pack: { id: 88 },
      dialog: { title: '购买正片' },
    });

    // P2-5 & P2-1: left AND right hostname boundaries for cm.bilibili.com and other commercial hosts
    expect(hasCommercialUrl('https://cm.bilibili.com/ad-showcase-h5/#/goods-select')).toBe(true);
    expect(hasCommercialUrl('https://sub.cm.bilibili.com/promo')).toBe(true);
    expect(hasCommercialUrl('https://cm.bilibili.com')).toBe(true);
    expect(hasCommercialUrl('https://notcm.bilibili.com/video/BV123')).toBe(false);
    expect(hasCommercialUrl('https://foo-cm.bilibili.com/page')).toBe(false);
    expect(hasCommercialUrl('https://cm.bilibili.com.example.invalid/')).toBe(false);
    expect(hasCommercialUrl('https://cm.bilibili.com-fake.invalid/')).toBe(false);
    expect(hasCommercialUrl('https://mall.bilibili.com.example.invalid/')).toBe(false);
    expect(hasCommercialUrl('https://u.jd.com.example.invalid/')).toBe(false);
  });

  it('filters Popular/Index and Dynamic gRPC ads while keeping normal cards', () => {
    const normalCard = makeMessageField(1, [
      makeMessageField(1, [makeMessageField(1, [makeStringField(2, 'Normal Popular')])]),
    ]);
    const adField11Card = makeMessageField(1, [makeMessageField(11, [makeStringField(1, 'Ad V5')])]);
    const adBaseInfoCard = makeMessageField(1, [
      makeMessageField(1, [
        makeMessageField(1, [makeStringField(2, 'Ad Base'), makeBytesField(12, new Uint8Array([1, 2]))]),
      ]),
    ]);

    const popPayload = encodeFields([normalCard, adField11Card, adBaseInfoCard]);
    const popRes = handlePopularGrpc(popPayload);
    expect(popRes.changed).toBe(true);
    expect(decodeFields(popRes.payload)).toHaveLength(1);

    const normalDyn = makeMessageField(1, [makeVarintField(1, 8)]); // AV
    const adDyn = makeMessageField(1, [makeVarintField(1, 15)]); // AD
    const dynPayload = encodeFields([makeMessageField(1, [normalDyn, adDyn])]);
    const dynRes = handleDynamicGrpc(dynPayload);
    expect(dynRes.changed).toBe(true);
    const dynList = decodeFields(getLastBytes(decodeFields(dynRes.payload), 1)!);
    expect(dynList).toHaveLength(1);
    expect(getLastVarint(decodeFields(dynList[0]!.bytes!), 1)).toBe(8n);
  });
});

describe('Player & Comment ad handlers', () => {
  it('cleans viewunite View, AIRelateAsync, RelatesFeed, legacy View/RelatesFeed, PlayViewUnite, and DmView', () => {
    const goodCard = makeMessageField(1, [makeVarintField(1, 1)]); // AV
    const gameCard = makeMessageField(1, [makeVarintField(1, 4)]); // GAME
    const cmStockCard = makeMessageField(1, [makeVarintField(1, 1), makeBytesField(11, new Uint8Array([9]))]);
    const uniqueIdCard = makeMessageField(1, [
      makeVarintField(1, 1),
      makeMessageField(12, [makeStringField(6, 'ad-uid')]),
    ]);

    const relatedModule = makeMessageField(2, [
      makeVarintField(1, 28),
      makeMessageField(22, [goodCard, gameCard, cmStockCard, uniqueIdCard]),
    ]);
    const headlineModule = makeMessageField(2, [
      makeVarintField(1, 3), // UGC_HEADLINE
      makeMessageField(5, [
        makeBytesField(1, new Uint8Array([0x0a, 0x03])), // promotional label -> remove
        makeStringField(2, 'Clean video title'), // preserve
      ]),
    ]);
    const activityModule = makeMessageField(2, [makeVarintField(1, 18)]);
    const payBarModule = makeMessageField(2, [makeVarintField(1, 29)]);

    const viewUnitePayload = encodeFields([
      makeMessageField(3, [makeVarintField(1, 1), makeBytesField(7, new Uint8Array([1]))]),
      makeMessageField(5, [
        makeMessageField(1, [
          makeMessageField(2, [headlineModule, relatedModule, activityModule, payBarModule]),
        ]),
      ]),
      makeBytesField(7, new Uint8Array([0xaa])), // cm
    ]);

    const res = handleViewUniteViewGrpc(viewUnitePayload);
    expect(res.changed).toBe(true);
    const root = decodeFields(res.payload);
    expect(hasField(root, 7)).toBe(false);
    const reqUser = decodeFields(getLastBytes(root, 3)!);
    expect(hasField(reqUser, 7)).toBe(false);
    const intro = decodeFields(
      getLastBytes(decodeFields(getLastBytes(decodeFields(getLastBytes(root, 5)!), 1)!), 2)!
    );
    expect(intro).toHaveLength(2);
    const outHeadline = decodeFields(getLastBytes(decodeFields(intro[0]!.bytes!), 5)!);
    expect(hasField(outHeadline, 1)).toBe(false);
    expect(getLastString(outHeadline, 2)).toBe('Clean video title');
    const relates = decodeFields(getLastBytes(decodeFields(intro[1]!.bytes!), 22)!);
    expect(relates).toHaveLength(1);

    // AIRelateAsync (legacy flat shape + collision guard for ModuleType 4/5 vs RelateCardType 4/5 + real AsyncModule shape)
    const aiPayload = encodeFields([
      makeBytesField(1, new Uint8Array([1])), // cm
      makeMessageField(2, [makeVarintField(1, 1)]), // good RelateCard (AV)
      makeMessageField(2, [makeVarintField(1, 5)]), // CM_TYPE RelateCard -> drop
      makeMessageField(2, [
        makeVarintField(1, 4), // GAME RelateCard (field 5 = game) -> drop
        makeBytesField(5, new Uint8Array([0x0a, 0x01, 0x67])),
      ]),
      makeMessageField(2, [
        makeVarintField(1, 4), // UGC_INTRODUCTION Module (field 6 = ugc_introduction, colliding type=4) -> PRESERVE!
        makeBytesField(6, new Uint8Array([0x0a, 0x04, 0x69, 0x6e, 0x74, 0x72])),
      ]),
      makeMessageField(2, [
        makeVarintField(1, 5), // KING_POSITION Module (field 7 = king_position, colliding type=5) -> PRESERVE!
        makeBytesField(7, new Uint8Array([0x0a, 0x04, 0x6b, 0x69, 0x6e, 0x67])),
      ]),
      makeMessageField(2, [
        makeVarintField(1, 4), // Module with varint id=42 (field 2 varint) -> PRESERVE!
        makeVarintField(2, 42),
      ]),
    ]);
    const aiRes = handleViewUniteAIRelateAsyncGrpc(aiPayload);
    expect(aiRes.changed).toBe(true);
    const aiFields = decodeFields(aiRes.payload);
    expect(hasField(aiFields, 1)).toBe(false);
    // Kept: good AV RelateCard + UGC_INTRODUCTION(4) + KING_POSITION(5) + varint-id Module(4) = 4 items
    const keptFlatItems = aiFields.filter((f) => f.fieldNumber === 2);
    expect(keptFlatItems).toHaveLength(4);
    expect(keptFlatItems.map((f) => getLastVarint(decodeFields(f.bytes!), 1))).toEqual([1n, 4n, 5n, 4n]);

    const asyncModulePayload = encodeFields([
      makeBytesField(1, new Uint8Array([2])), // cm
      makeMessageField(2, [
        // AsyncModule.modules (field 1 repeated Module)
        makeMessageField(1, [makeVarintField(1, 55)]), // MERCHANDISE -> drop
        makeMessageField(1, [
          makeVarintField(1, 28), // RELATED_RECOMMEND
          makeMessageField(22, [goodCard, gameCard, cmStockCard]),
        ]),
        makeVarintField(99, 777), // unknown AsyncModule field -> preserve
      ]),
    ]);
    const aiAsyncRes = handleViewUniteAIRelateAsyncGrpc(asyncModulePayload);
    expect(aiAsyncRes.changed).toBe(true);
    const aiAsyncRoot = decodeFields(aiAsyncRes.payload);
    expect(hasField(aiAsyncRoot, 1)).toBe(false);
    const outAsyncMod = decodeFields(getLastBytes(aiAsyncRoot, 2)!);
    const remainingMods = outAsyncMod.filter((f) => f.fieldNumber === 1);
    expect(remainingMods).toHaveLength(1);
    expect(getLastVarint(outAsyncMod, 99)).toBe(777n);
    const asyncRelates = decodeFields(getLastBytes(decodeFields(remainingMods[0]!.bytes!), 22)!);
    expect(asyncRelates).toHaveLength(1);

    // RelatesFeed: including split multi-instance cm_stock (field 11: google.protobuf.Any)
    const cmStockNonEmptyThenEmpty = makeMessageField(1, [
      makeVarintField(1, 1),
      makeBytesField(11, new Uint8Array([0x0a, 0x02, 0x61, 0x64])),
      makeBytesField(11, new Uint8Array(0)),
    ]);
    const cmStockEmptyThenNonEmpty = makeMessageField(1, [
      makeVarintField(1, 1),
      makeBytesField(11, new Uint8Array(0)),
      makeBytesField(11, new Uint8Array([0x0a, 0x02, 0x61, 0x64])),
    ]);
    const cmStockEmptyEmpty = makeMessageField(1, [
      makeVarintField(1, 1),
      makeBytesField(11, new Uint8Array(0)),
      makeBytesField(11, new Uint8Array(0)),
      makeStringField(2, 'keep-empty-cm-stock'),
    ]);
    const rfRes = handleViewUniteRelatesFeedGrpc(
      encodeFields([
        goodCard,
        gameCard,
        cmStockNonEmptyThenEmpty,
        cmStockEmptyThenNonEmpty,
        cmStockEmptyEmpty,
      ])
    );
    expect(rfRes.changed).toBe(true);
    const rfRemaining = decodeFields(rfRes.payload);
    expect(rfRemaining).toHaveLength(2);
    expect(getLastString(decodeFields(rfRemaining[1]!.bytes!), 2)).toBe('keep-empty-cm-stock');

    // Legacy view.v1 View + RelatesFeed
    const legacyGood = makeMessageField(10, [makeStringField(1, 'Good')]);
    const legacyAd = makeMessageField(10, [makeStringField(1, 'Ad'), makeBytesField(28, new Uint8Array([1]))]);
    const legacyRes = handleLegacyViewGrpc(
      encodeFields([
        legacyGood,
        legacyAd,
        makeBytesField(23, new Uint8Array([1])),
        makeBytesField(30, new Uint8Array([1])),
        makeBytesField(31, new Uint8Array([1])),
        makeBytesField(41, new Uint8Array([1])),
        makeBytesField(50, new Uint8Array([1])),
      ])
    );
    expect(legacyRes.changed).toBe(true);
    const legacyFields = decodeFields(legacyRes.payload);
    expect(legacyFields).toHaveLength(1);
    expect(legacyFields[0]?.fieldNumber).toBe(10);

    const legacyFeedRes = handleLegacyRelatesFeedGrpc(
      encodeFields([
        makeMessageField(1, [makeStringField(1, 'Good')]),
        makeMessageField(1, [makeBytesField(28, new Uint8Array([2]))]),
      ])
    );
    expect(legacyFeedRes.changed).toBe(true);
    expect(decodeFields(legacyFeedRes.payload)).toHaveLength(1);

    // PlayViewUnite
    const pvuRes = handlePlayViewUniteGrpc(
      encodeFields([makeMessageField(9, [makeVarintField(1, 1), makeBytesField(2, new Uint8Array([5]))])])
    );
    expect(pvuRes.changed).toBe(true);
    expect(hasField(decodeFields(getLastBytes(decodeFields(pvuRes.payload), 9)!), 2)).toBe(false);

    // DmView: removes activity_meta (18), qoe (25), and commercial #MALL#/goods_id CommandDm,
    // while preserving #VOTE#, #ATTENTION#, and #LINK# with explicit is_ad:false even when content mentions a domain
    const voteCmd = makeMessageField(1, [
      makeStringField(4, '#VOTE#'),
      makeStringField(5, '喜欢哪个选项'),
      makeVarintField(6, 12000),
      makeStringField(9, '{"question":"A/B"}'),
    ]);
    const attentionCmd = makeMessageField(1, [
      makeStringField(4, '#ATTENTION#'),
      makeStringField(5, '关注UP主'),
      makeVarintField(6, 25000),
    ]);
    const nonAdLinkCmd = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '本课讲解 jd.com 的 DNS 配置'),
      makeVarintField(6, 30000),
      makeStringField(9, '{"bvid":"BV1xx411c7mD","is_ad":false}'),
    ]);
    const promoUrlWithIsAdFalseCmd = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '优惠推广 https://jd.com/synthetic-promotion'),
      makeVarintField(6, 32000),
      makeStringField(9, '{"is_ad":false}'),
    ]);
    const disguisedGoodsLinkCmd = makeMessageField(1, [
      makeStringField(4, '#LINK#'),
      makeStringField(5, '普通标题'),
      makeStringField(9, '{"is_ad":false,"goods_id":"998877"}'),
    ]);
    const commercialCmd = makeMessageField(1, [
      makeStringField(4, '#MALL#'),
      makeStringField(5, '限时特惠'),
      makeStringField(9, '{"url":"https://mall.bilibili.com/promo","is_ad":false}'),
    ]);
    const dmRes = handleDmViewGrpc(
      encodeFields([
        makeBytesField(18, new Uint8Array([1])),
        makeMessageField(22, [
          voteCmd,
          commercialCmd,
          nonAdLinkCmd,
          promoUrlWithIsAdFalseCmd,
          disguisedGoodsLinkCmd,
          attentionCmd,
          makeVarintField(2, 99),
        ]),
        makeBytesField(25, new Uint8Array([3])),
      ])
    );
    expect(dmRes.changed).toBe(true);
    const dmFields = decodeFields(dmRes.payload);
    expect(hasField(dmFields, 18)).toBe(false);
    expect(hasField(dmFields, 25)).toBe(false);
    const cmdFields = decodeFields(getLastBytes(dmFields, 22)!);
    const keptCmds = cmdFields
      .filter((f) => f.fieldNumber === 1)
      .map((f) => ({
        command: getLastString(decodeFields(f.bytes!), 4),
        content: getLastString(decodeFields(f.bytes!), 5),
      }));
    expect(keptCmds).toEqual([
      { command: '#VOTE#', content: '喜欢哪个选项' },
      { command: '#LINK#', content: '本课讲解 jd.com 的 DNS 配置' },
      { command: '#ATTENTION#', content: '关注UP主' },
    ]);
    expect(getLastVarint(cmdFields, 2)).toBe(99n);

    // DmView URL-field & hostname boundary matrix (covers url/link/jump_url/target_url,
    // path/query domain mentions, userinfo@, non-matching suffixes, JSON escapes, and uppercase/port/trailing dot)
    const keepCases: Array<{ label: string; extra: string; command?: string }> = [
      { label: 'url-path-vip-isAdFalse', extra: '{"is_ad":false,"url":"https://docs.example.test/vip.com/manual"}' },
      { label: 'link-query-3cn-isAdFalse', extra: '{"is_ad":false,"link":"https://docs.example.test/?topic=/3.cn/manual"}' },
      { label: 'jump-path-jd-isAdFalse', extra: '{"is_ad":false,"jump_url":"https://docs.example.test/jd.com/guide"}' },
      { label: 'target-path-vip-noIsAd', extra: '{"target_url":"https://docs.example.test/vip.com/manual"}' },
      { label: 'url-query-3cn-noIsAd', extra: '{"url":"https://docs.example.test/?topic=/3.cn/manual"}' },
      { label: 'link-path-jd-noIsAd', extra: '{"link":"https://docs.example.test/jd.com/guide"}' },
      { label: 'non-target-notjd', extra: '{"url":"https://notjd.com/"}' },
      { label: 'non-target-subdomain-prefix', extra: '{"url":"https://jd.com.example.test/"}' },
      { label: 'userinfo-at-docs', extra: '{"jump_url":"https://jd.com@docs.example.test/"}' },
      { label: 'bili-video-scheme', extra: '{"target_url":"bilibili://video/123"}' },
      { label: 'grade-preserved', command: '#GRADE#', extra: '{"url":"https://jd.com/ignored"}' },
    ];
    const dropCases: Array<{ label: string; extra: string }> = [
      { label: 'drop-upper-port-dot', extra: '{"is_ad":false,"url":"HTTPS://ITEM.JD.COM.:8443/p"}' },
      { label: 'drop-3cn', extra: '{"is_ad":false,"link":"https://3.cn/abc"}' },
      { label: 'drop-vip', extra: '{"is_ad":false,"jump_url":"https://vip.com/x"}' },
      { label: 'drop-b23-cm-ad', extra: '{"is_ad":false,"target_url":"https://b23.tv/cm-ad"}' },
      { label: 'drop-tbopen-slash-escape', extra: '{"is_ad":false,"url":"tbopen:\\/\\/item"}' },
      { label: 'drop-tbopen-unicode-escape', extra: '{"is_ad":false,"url":"tbopen:\\u002f\\u002fitem"}' },
    ];

    const matrixCmds = [
      ...keepCases.map((c) =>
        makeMessageField(1, [
          makeStringField(4, c.command ?? '#LINK#'),
          makeStringField(5, c.label),
          makeStringField(9, c.extra),
        ])
      ),
      ...dropCases.map((c) =>
        makeMessageField(1, [
          makeStringField(4, '#LINK#'),
          makeStringField(5, c.label),
          makeStringField(9, c.extra),
        ])
      ),
    ];
    const matrixRes = handleDmViewGrpc(encodeFields([makeMessageField(22, matrixCmds)]));
    expect(matrixRes.changed).toBe(true);
    const matrixKeptLabels = decodeFields(getLastBytes(decodeFields(matrixRes.payload), 22)!)
      .filter((f) => f.fieldNumber === 1)
      .map((f) => getLastString(decodeFields(f.bytes!), 5));
    expect(matrixKeptLabels).toEqual(keepCases.map((c) => c.label));

    // Parenthesized query-example & balanced-URI lexer regression matrix:
    // 4 URL fields x 2 JSON escapes (\/ and \u002f) x 2 is_ad modes (false / omitted) x 3 query examples,
    // plus free-text content cases and commercial drop cases.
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

    const parenKeepCases: Array<{ label: string; content: string; extra: string; command?: string }> = [];
    for (const key of urlKeys) {
      for (const esc of slashEscapes) {
        for (const isAdFalse of [true, false]) {
          for (const ex of queryExamples) {
            const label = `keep-${key}-${esc.name}-${isAdFalse ? 'adFalse' : 'noAd'}-${ex.name}`;
            const escapedUrl = esc.encode(ex.raw);
            const extra = isAdFalse
              ? `{"is_ad":false,"${key}":"${escapedUrl}"}`
              : `{"${key}":"${escapedUrl}"}`;
            parenKeepCases.push({ label, content: label, extra });
          }
        }
      }
    }
    parenKeepCases.push(
      {
        label: 'keep-content-doc-tbopen',
        content: '参考 https://docs.example.test/?example=(tbopen://item)',
        extra: '{}',
      },
      {
        label: 'keep-content-doc-jd',
        content: '参考 https://docs.example.test/?example=(https://jd.com/item)',
        extra: '{}',
      },
      {
        label: 'keep-content-doc-vip',
        content: '参考 https://docs.example.test/?q=(vip.com)',
        extra: '{}',
      },
      {
        label: 'keep-content-nested-parens',
        content: '参考 (https://docs.example.test/?example=(tbopen://item))',
        extra: '{}',
      },
      {
        label: 'keep-content-query-url-eq-jd',
        content: '参考 https://docs.example.test/?url=https://jd.com/item',
        extra: '{"is_ad":false}',
      },
      {
        label: 'keep-extra-desc-query-url-eq-jd',
        content: '普通标题',
        extra: '{"is_ad":false,"description":"参考 https://docs.example.test/?url=https://jd.com/item"}',
      },
      {
        label: 'keep-extra-url-query-eq-jd',
        content: '普通标题',
        extra: '{"is_ad":false,"url":"https://docs.example.test/?url=https://jd.com/item"}',
      },
      {
        label: 'keep-non-boundary-myhttps',
        content: '变量 myhttps://jd.com/item 仅示例',
        extra: '{"is_ad":false}',
      },
      {
        label: 'keep-non-boundary-prefix-tbopen',
        content: '变量 foo_tbopen://item 仅示例',
        extra: '{"is_ad":false}',
      },
      { label: 'keep-sibling-vote', command: '#VOTE#', content: 'vote-ok', extra: '{}' },
      { label: 'keep-sibling-attention', command: '#ATTENTION#', content: 'att-ok', extra: '{}' },
      { label: 'keep-sibling-up', command: '#UP#', content: 'up-ok', extra: '{}' },
      { label: 'keep-sibling-grade', command: '#GRADE#', content: 'grade-ok', extra: '{}' }
    );

    const parenDropCases: Array<{ label: string; content: string; extra: string }> = [
      { label: 'drop-content-paren-tbopen', content: '点击 (tbopen://item)', extra: '{"is_ad":false}' },
      { label: 'drop-content-paren-jd', content: '点击 (https://jd.com/item)', extra: '{"is_ad":false}' },
      {
        label: 'drop-content-adjacent-parens',
        content: '(https://docs.example.test/)(tbopen://item)',
        extra: '{"is_ad":false}',
      },
      {
        label: 'drop-content-mixed-doc-and-scheme',
        content: '文档 https://docs.example.test/ 优惠 tbopen://item',
        extra: '{"is_ad":false}',
      },
      { label: 'drop-content-bare-vip-paren', content: '优惠 (vip.com)', extra: '{}' },
      { label: 'drop-content-eq-jd', content: 'URL=https://jd.com/item', extra: '{"is_ad":false}' },
      { label: 'drop-content-cjk-jd', content: '点击https://jd.com/item', extra: '{"is_ad":false}' },
      {
        label: 'drop-extra-desc-eq-jd',
        content: '普通文案',
        extra: '{"is_ad":false,"description":"URL=https://jd.com/item"}',
      },
      {
        label: 'drop-extra-desc-cjk-jd',
        content: '普通文案',
        extra: '{"is_ad":false,"description":"点击https://jd.com/item"}',
      },
      { label: 'drop-content-cjk-tbopen', content: '点击tbopen://item', extra: '{"is_ad":false}' },
      { label: 'drop-content-eq-tbopen', content: 'link=tbopen://item', extra: '{"is_ad":false}' },
      {
        label: 'drop-mixed-safe-url-commercial-jump',
        content: '混合字段',
        extra:
          '{"is_ad":false,"url":"https://docs.example.test/?example=(tbopen://item)","jump_url":"https://jd.com/item"}',
      },
      {
        label: 'drop-mixed-safe-url-commercial-scheme-jump',
        content: '混合字段唤端',
        extra:
          '{"is_ad":false,"url":"https://docs.example.test/?example=(tbopen://item)","jump_url":"tbopen:\\/\\/item"}',
      },
    ];
    for (const key of urlKeys) {
      parenDropCases.push(
        {
          label: `drop-${key}-tbopen-slash`,
          content: '跳转',
          extra: `{"is_ad":false,"${key}":"tbopen:\\/\\/item"}`,
        },
        {
          label: `drop-${key}-tbopen-u002f`,
          content: '跳转',
          extra: `{"is_ad":false,"${key}":"tbopen:\\u002f\\u002fitem"}`,
        }
      );
    }

    const parenCmds = [
      ...parenKeepCases.map((c) =>
        makeMessageField(1, [
          makeStringField(4, c.command ?? '#LINK#'),
          makeStringField(5, c.content),
          makeStringField(9, c.extra),
        ])
      ),
      ...parenDropCases.map((c) =>
        makeMessageField(1, [
          makeStringField(4, '#LINK#'),
          makeStringField(5, c.content),
          makeStringField(9, c.extra),
        ])
      ),
    ];
    const parenRes = handleDmViewGrpc(encodeFields([makeMessageField(22, parenCmds)]));
    expect(parenRes.changed).toBe(true);
    const parenKeptContents = decodeFields(getLastBytes(decodeFields(parenRes.payload), 22)!)
      .filter((f) => f.fieldNumber === 1)
      .map((f) => getLastString(decodeFields(f.bytes!), 5));
    expect(parenKeptContents).toEqual(parenKeepCases.map((c) => c.content));
  });

  it('cleans Reply/MainList gRPC and JSON comment ads while preserving genuine UP-pinned comments', () => {
    const cmCard = makeMessageField(28, [makeVarintField(1, 3)]); // CM
    const opCard = makeMessageField(28, [makeVarintField(1, 5)]); // OPERATION
    const voteCard = makeMessageField(28, [makeVarintField(1, 6)]); // VOTE (keep!)

    const genuineReply = makeMessageField(14, [
      makeMessageField(12, [makeStringField(1, '感谢大家三连支持！参考资料见置顶文档')]),
    ]);
    const spoofHostNonCommercialReply = makeMessageField(14, [
      makeMessageField(12, [
        makeStringField(1, '技术讨论示例 https://cm.bilibili.com.example.invalid/ 非广告'),
        makeMessageField(5, [
          makeStringField(1, 'https://cm.bilibili.com.example.invalid/'),
          makeMessageField(2, [makeStringField(1, '示例文档')]),
        ]),
      ]),
    ]);
    const adUrlReply = makeMessageField(14, [
      makeMessageField(12, [makeStringField(1, '好物推荐 https://b23.tv/cm-xyz 限时优惠')]),
    ]);
    const realCmBiliReply = makeMessageField(14, [
      makeMessageField(12, [
        makeStringField(1, '推广 https://cm.bilibili.com/ad-showcase-h5/#/goods-select'),
      ]),
    ]);
    const appInstallReply = makeMessageField(14, [
      makeMessageField(12, [
        makeStringField(1, '点击体验'),
        makeMessageField(5, [
          makeStringField(1, 'https://example.com/dl'),
          makeMessageField(2, [makeStringField(6, 'com.example.shopapp')]),
        ]),
      ]),
    ]);

    const mainListPayload = encodeFields([
      makeBytesField(11, new Uint8Array([1])), // cm
      makeBytesField(27, new Uint8Array([2])), // mixed_cards
      cmCard,
      opCard,
      voteCard,
      genuineReply,
      spoofHostNonCommercialReply,
      adUrlReply,
      realCmBiliReply,
      appInstallReply,
    ]);

    const res = handleReplyMainListGrpc(mainListPayload);
    expect(res.changed).toBe(true);
    const out = decodeFields(res.payload);
    expect(hasField(out, 11)).toBe(false);
    expect(hasField(out, 27)).toBe(false);
    const remainingTopCards = out.filter((f) => f.fieldNumber === 28);
    expect(remainingTopCards).toHaveLength(1);
    expect(getLastVarint(decodeFields(remainingTopCards[0]!.bytes!), 1)).toBe(6n);
    const remainingTopReplies = out.filter((f) => f.fieldNumber === 14);
    expect(remainingTopReplies).toHaveLength(2);
    const keptMessages = remainingTopReplies.map((r) =>
      getLastString(decodeFields(getLastBytes(decodeFields(r.bytes!), 12)!), 1)
    );
    expect(keptMessages[0]).toContain('感谢大家三连支持');
    expect(keptMessages[1]).toContain('https://cm.bilibili.com.example.invalid/');

    // JSON: preserve https://cm.bilibili.com.example.invalid/ while dropping real commercial URLs
    const replyJson: Record<string, unknown> = {
      code: 0,
      data: {
        cm: { source: {} },
        cm_info: { ads: {} },
        subject_top_cards: [{ type: 3 }, { type: 6, title: 'Vote' }],
        notice: { link: 'https://mall.bilibili.com/promo' },
        top_replies: [
          { content: { message: 'UP 主补充说明' } },
          {
            content: {
              message: '域名边界说明 https://cm.bilibili.com.example.invalid/',
              jump_url: {
                'https://cm.bilibili.com.example.invalid/': { title: '文档' },
              },
            },
          },
          { content: { message: '领券 https://u.jd.com/abc' } },
          { content: { message: '推广 https://cm.bilibili.com/ad-showcase-h5/#/goods-select' } },
        ],
        top: {
          upper: {
            content: {
              message: '点这里',
              jump_url: { 'https://example.com': { app_package_name: 'com.ad.pkg' } },
            },
          },
        },
      },
    };
    expect(handleReplyJson(replyJson)).toBe(true);
    const d = replyJson.data as Record<string, unknown>;
    expect(d.cm).toBeUndefined();
    expect(d.cm_info).toBeUndefined();
    expect(d.notice).toBeUndefined();
    expect(d.subject_top_cards).toEqual([{ type: 6, title: 'Vote' }]);
    expect(d.top_replies).toEqual([
      { content: { message: 'UP 主补充说明' } },
      {
        content: {
          message: '域名边界说明 https://cm.bilibili.com.example.invalid/',
          jump_url: {
            'https://cm.bilibili.com.example.invalid/': { title: '文档' },
          },
        },
      },
    ]);
    expect((d.top as Record<string, unknown>).upper).toBeNull();
  });
});

describe('SponsorBlock parsing, last-one-wins requests, and split-message protobuf injectors', () => {
  it('decodes duplicate aid/cid/segment_index scalars in ViewProgressReq & DmSegMobileReq using last-one-wins', () => {
    const vpReq = wrapGrpcFrame(
      encodeFields([
        makeVarintField(1, 170001n),
        makeVarintField(2, 111n),
        makeVarintField(1, 114782732553975n), // last aid wins
        makeVarintField(2, 987654321n), // last cid wins
      ]),
      0
    );
    expect(decodeViewProgressReq(vpReq)).toEqual({
      aid: 114782732553975n,
      cid: 987654321n,
    });

    const dmReq = wrapGrpcFrame(
      encodeFields([
        makeVarintField(1, 170001n),
        makeVarintField(2, 111n),
        makeVarintField(3, 2n),
        makeVarintField(4, 1n),
        makeVarintField(1, 455017605n), // last pid wins
        makeVarintField(2, 222222n), // last oid wins
        makeVarintField(3, 1n), // last type wins
        makeVarintField(4, 3n), // last segment_index wins
      ]),
      0
    );
    expect(decodeDmSegMobileReq(dmReq)).toEqual({
      aid: 455017605n,
      cid: 222222n,
      segmentIndex: 3,
    });
  });

  it('filters actionType, cid mismatch, short segments, merges same-category overlaps, and preserves cross-category boundaries', () => {
    const raw = JSON.stringify([
      { actionType: 'skip', category: 'sponsor', segment: [10, 30], cid: '100', videoDuration: 240.8 },
      { actionType: 'skip', category: 'sponsor', segment: [25, 45], cid: '100', videoDuration: 241.2 },
      { actionType: 'mute', category: 'sponsor', segment: [50, 60], cid: '100' },
      { actionType: 'skip', category: 'sponsor', segment: [70, 70.5], cid: '100' },
      { actionType: 'skip', category: 'sponsor', segment: [80, 100], cid: '999' },
      { actionType: 'skip', category: 'selfpromo', segment: [120, 150], cid: '0' },
    ]);
    const segments = parseAndMergeSegments(raw, '100');
    expect(segments).toEqual([
      { start: 10, end: 45, category: 'sponsor', uuid: undefined, videoDuration: 241.2 },
      { start: 120, end: 150, category: 'selfpromo', uuid: undefined },
    ]);

    // Adjacent different categories MUST stay distinct: intro [0, 30] + sponsor [30, 60]
    const adjacentCrossCat = parseAndMergeSegments(
      JSON.stringify([
        { actionType: 'skip', category: 'intro', segment: [0, 30], cid: '100', videoDuration: 200 },
        { actionType: 'skip', category: 'sponsor', segment: [30, 60], cid: '100', videoDuration: 200 },
      ]),
      '100'
    );
    expect(adjacentCrossCat).toEqual([
      { start: 0, end: 30, category: 'intro', uuid: undefined, videoDuration: 200 },
      { start: 30, end: 60, category: 'sponsor', uuid: undefined, videoDuration: 200 },
    ]);

    // Partially overlapping different categories MUST clip later start without swallowing category:
    // intro [0, 32] + sponsor [30, 60] -> intro [0, 32], sponsor [32, 60]
    const overlappingCrossCat = parseAndMergeSegments(
      JSON.stringify([
        { actionType: 'skip', category: 'intro', segment: [0, 32], cid: '100', videoDuration: 200 },
        { actionType: 'skip', category: 'sponsor', segment: [30, 60], cid: '100', videoDuration: 200 },
        { actionType: 'skip', category: 'sponsor', segment: [55, 75], cid: '100', videoDuration: 200 },
        { actionType: 'skip', category: 'outro', segment: [74.0, 75.3], cid: '100', videoDuration: 205 },
      ]),
      '100'
    );
    expect(overlappingCrossCat).toEqual([
      { start: 0, end: 32, category: 'intro', uuid: undefined, videoDuration: 200 },
      { start: 32, end: 75, category: 'sponsor', uuid: undefined, videoDuration: 205 },
    ]);
  });

  it('exposes complete unified category metadata (emoji, label, bright RGB color) with safe fallback', () => {
    const expected: Record<string, { chapter: string; color: number }> = {
      sponsor: { chapter: '🟢 赞助广告', color: 0x00ff66 },
      selfpromo: { chapter: '🟡 自我推广', color: 0xffee00 },
      intro: { chapter: '🩵 片头', color: 0x00f0ff },
      outro: { chapter: '🔵 片尾', color: 0x60a5fa },
      interaction: { chapter: '🟣 三连提醒', color: 0xff66ff },
      preview: { chapter: '🔷 预告回顾', color: 0x38bdf8 },
      filler: { chapter: '🟪 填充闲聊', color: 0xc084fc },
      music_offtopic: { chapter: '🟠 非音乐部分', color: 0xffaa00 },
      exclusive_access: { chapter: '🟩 专属合作', color: 0x34d399 },
      poi_highlight: { chapter: '⭐ 精彩看点', color: 0xffd700 },
    };
    for (const [cat, exp] of Object.entries(expected)) {
      expect(CATEGORY_META[cat]).toBeDefined();
      expect(getCategoryChapterLabel(cat)).toBe(exp.chapter);
      expect(getCategoryDanmakuColor(cat)).toBe(exp.color);
    }
    expect(getCategoryMeta('unknown_custom_cat')).toEqual(DEFAULT_CATEGORY_META);
    expect(getCategoryChapterLabel('unknown_custom_cat')).toBe('🟢 跳过片段');
    expect(getCategoryDanmakuColor('unknown_custom_cat')).toBe(0x00ff66);
  });

  it('merges split video_guide & video_point wire instances without losing UP chapters, cards, or unknown fields', () => {
    const upChapter1 = makeMessageField(1, [
      makeVarintField(1, 2),
      makeVarintField(2, 0),
      makeVarintField(3, 40),
      makeStringField(4, '第一章'),
      makeStringField(5, ''),
    ]);
    const upChapter2 = makeMessageField(1, [
      makeVarintField(1, 2),
      makeVarintField(2, 40),
      makeVarintField(3, 200),
      makeStringField(4, '第二章'),
      makeStringField(5, ''),
    ]);

    // Split video_guide across TWO wire occurrences of field 1!
    const videoGuidePart1 = makeMessageField(1, [
      makeMessageField(1, [makeStringField(1, 'card-from-part1')]), // material/card field 1
      makeMessageField(2, [upChapter1]), // first video_point instance
      makeVarintField(777, 11111n), // unknown field in part 1
    ]);
    const videoGuidePart2 = makeMessageField(1, [
      makeMessageField(2, [
        upChapter2, // UP chapter in part 2
        makeBytesField(2, new Uint8Array([0x0a, 0x0b])), // point_material in part 2
        makeStringField(888, 'unknown-in-video-point'), // unknown field inside video_point
      ]),
      makeBytesField(778, new Uint8Array([0xde, 0xad])), // unknown field in part 2
    ]);

    const dmResourceField = makeMessageField(4, [
      makeMessageField(1, [
        makeStringField(4, '#VOTE#'),
        makeStringField(5, '投票测试'),
        makeVarintField(6, 15000),
        makeStringField(999, 'unknown-command-dm-field'),
      ]),
      makeMessageField(2, [makeVarintField(1, 5000)]), // attention card
      makeVarintField(888, 42n), // unknown field inside DmResource
    ]);

    const viewProgressReply = encodeFields([
      videoGuidePart1,
      dmResourceField, // MUST be preserved intact!
      videoGuidePart2,
    ]);

    const res = injectViewUniteViewProgress(viewProgressReply, [
      { start: 50.2, end: 80.7, category: 'sponsor' },
    ]);
    expect(res.changed).toBe(true);

    const root = decodeFields(res.payload);
    // B2 regression: field 4 (DmResource with #VOTE#, attention, unknown fields) MUST survive untouched!
    expect(hasField(root, 4)).toBe(true);
    const preservedDm = decodeFields(getLastBytes(root, 4)!);
    const preservedCmd = decodeFields(getLastBytes(preservedDm, 1)!);
    expect(getLastString(preservedCmd, 4)).toBe('#VOTE#');
    expect(getLastString(preservedCmd, 5)).toBe('投票测试');
    expect(getLastVarint(preservedCmd, 6)).toBe(15000n);
    expect(getLastString(preservedCmd, 999)).toBe('unknown-command-dm-field');
    expect(getLastVarint(preservedDm, 888)).toBe(42n);
    // Consolidated into a single merged video_guide field 1
    expect(root.filter((f) => f.fieldNumber === 1)).toHaveLength(1);

    const videoGuide = decodeFields(getLastBytes(root, 1)!);
    // Card and unknown fields from BOTH split video_guide parts survive!
    expect(getLastString(decodeFields(getLastBytes(videoGuide, 1)!), 1)).toBe('card-from-part1');
    expect(getLastVarint(videoGuide, 777)).toBe(11111n);
    expect(getLastBytes(videoGuide, 778)).toEqual(new Uint8Array([0xde, 0xad]));

    const videoPoint = decodeFields(getLastBytes(videoGuide, 2)!);
    expect(getLastVarint(videoPoint, 3)).toBe(1n); // point_permanent = true
    expect(getLastBytes(videoPoint, 2)).toEqual(new Uint8Array([0x0a, 0x0b])); // point_material preserved
    expect(getLastString(videoPoint, 888)).toBe('unknown-in-video-point'); // unknown field preserved

    // Merged chapters: [0..40] 第一章, [40..50] 第二章, [50..81] 空降助手, [81..200] 第二章
    const pointMsgs = videoPoint.filter((f) => f.fieldNumber === 1);
    expect(pointMsgs).toHaveLength(4);

    const parsedPts = pointMsgs.map((pm) => {
      const pf = decodeFields(pm.bytes!);
      expect(pf.find((f) => f.fieldNumber === 1)?.wireType).toBe(WIRE_TYPE_VARINT);
      expect(pf.find((f) => f.fieldNumber === 2)?.wireType).toBe(WIRE_TYPE_VARINT);
      expect(pf.find((f) => f.fieldNumber === 3)?.wireType).toBe(WIRE_TYPE_VARINT);
      return {
        from: Number(getLastVarint(pf, 2)),
        to: Number(getLastVarint(pf, 3)),
        content: getLastString(pf, 4),
      };
    });

    expect(parsedPts).toEqual([
      { from: 0, to: 40, content: '第一章' },
      { from: 40, to: 50, content: '第二章' },
      { from: 50, to: 81, content: '🟢 赞助广告' },
      { from: 81, to: 200, content: '第二章' },
    ]);

    // Legacy view.v1.ViewProgressReply: MUST preserve field 1 (video_guide with Attention, CommandDm, unknown fields)
    const legacyVideoGuide = makeMessageField(1, [
      makeMessageField(1, [makeVarintField(1, 3000)]), // Attention
      makeMessageField(2, [makeStringField(4, '#VOTE#'), makeStringField(5, '旧版投票')]), // CommandDm
      makeStringField(777, 'legacy-unknown-guide-field'),
    ]);
    const legacyReply = encodeFields([legacyVideoGuide, makeStringField(555, 'legacy-root-unknown')]);
    const legacyRes = injectLegacyViewProgress(legacyReply, [
      { start: 10, end: 25, category: 'intro', videoDuration: 120.9 },
    ]);
    const legacyRoot = decodeFields(legacyRes.payload);
    expect(hasField(legacyRoot, 1)).toBe(true);
    const preservedLegacyGuide = decodeFields(getLastBytes(legacyRoot, 1)!);
    expect(getLastString(preservedLegacyGuide, 777)).toBe('legacy-unknown-guide-field');
    expect(getLastString(decodeFields(getLastBytes(preservedLegacyGuide, 2)!), 4)).toBe('#VOTE#');
    expect(getLastString(legacyRoot, 555)).toBe('legacy-root-unknown');
    expect(getLastVarint(legacyRoot, 6)).toBe(1n);
    const legacyPts = legacyRoot
      .filter((f) => f.fieldNumber === 4)
      .map((f) => {
        const pf = decodeFields(f.bytes!);
        return {
          type: Number(getLastVarint(pf, 1)),
          from: Number(getLastVarint(pf, 2)),
          to: Number(getLastVarint(pf, 3)),
          content: getLastString(pf, 4),
        };
      });
    expect(legacyPts).toEqual([
      { type: 2, from: 0, to: 10, content: '正片' },
      { type: 2, from: 10, to: 25, content: '🩵 片头' },
      { type: 2, from: 25, to: 120, content: '正片' },
    ]);
  });

  it('fills continuous chapters starting from 0 when video has no UP chapters (multi-segment & zero-start edge cases)', () => {
    const emptyReply = new Uint8Array(0);

    // Multi-segment with gap & videoDuration
    const res1 = injectViewUniteViewProgress(emptyReply, [
      { start: 30, end: 45.979, category: 'sponsor', videoDuration: 141.233 },
      { start: 90, end: 105, category: 'selfpromo', videoDuration: 141.233 },
    ]);
    const vp1 = decodeFields(
      getLastBytes(decodeFields(getLastBytes(decodeFields(res1.payload), 1)!), 2)!
    );
    const pts1 = vp1
      .filter((f) => f.fieldNumber === 1)
      .map((f) => {
        const pf = decodeFields(f.bytes!);
        return {
          from: Number(getLastVarint(pf, 2)),
          to: Number(getLastVarint(pf, 3)),
          content: getLastString(pf, 4),
        };
      });
    expect(pts1).toEqual([
      { from: 0, to: 30, content: '正片' },
      { from: 30, to: 46, content: '🟢 赞助广告' },
      { from: 46, to: 90, content: '正片' },
      { from: 90, to: 105, content: '🟡 自我推广' },
      { from: 105, to: 141, content: '正片' },
    ]);

    // Segment starting at 0 should not create an empty [0, 0] chapter
    const res2 = injectViewUniteViewProgress(emptyReply, [
      { start: 0, end: 15, category: 'intro', videoDuration: 100 },
    ]);
    const vp2 = decodeFields(
      getLastBytes(decodeFields(getLastBytes(decodeFields(res2.payload), 1)!), 2)!
    );
    const pts2 = vp2
      .filter((f) => f.fieldNumber === 1)
      .map((f) => {
        const pf = decodeFields(f.bytes!);
        return {
          from: Number(getLastVarint(pf, 2)),
          to: Number(getLastVarint(pf, 3)),
          content: getLastString(pf, 4),
        };
      });
    expect(pts2).toEqual([
      { from: 0, to: 15, content: '🩵 片头' },
      { from: 15, to: 100, content: '正片' },
    ]);

    // Duration boundary clipping & post-rounding integer overlap normalization:
    // Same-category [10.1, 20.1] -> [10, 21] and [20.2, 30.2] -> [20, 31] merge cleanly into [10, 31] (zero overlap!)
    // Different-category intro [0, 30.1] -> [0, 31] and sponsor [30.2, 60] -> [30, 60] align at 31 without merging!
    // [90, 110] clips to [90, 100]; [110, 120] is discarded as out-of-bounds.
    const res3 = injectViewUniteViewProgress(emptyReply, [
      { start: 10.1, end: 20.1, category: 'sponsor', videoDuration: 100 },
      { start: 20.2, end: 30.2, category: 'sponsor', videoDuration: 100 },
      { start: 90, end: 110, category: 'outro', videoDuration: 100 },
      { start: 110, end: 120, category: 'sponsor', videoDuration: 100 },
    ]);
    expect(res3.changed).toBe(true);
    const vp3 = decodeFields(
      getLastBytes(decodeFields(getLastBytes(decodeFields(res3.payload), 1)!), 2)!
    );
    const pts3 = vp3
      .filter((f) => f.fieldNumber === 1)
      .map((f) => {
        const pf = decodeFields(f.bytes!);
        return {
          from: Number(getLastVarint(pf, 2)),
          to: Number(getLastVarint(pf, 3)),
          content: getLastString(pf, 4),
        };
      });
    expect(pts3).toEqual([
      { from: 0, to: 10, content: '正片' },
      { from: 10, to: 31, content: '🟢 赞助广告' },
      { from: 31, to: 90, content: '正片' },
      { from: 90, to: 100, content: '🔵 片尾' },
    ]);

    // Cross-category integer rounding overlap: intro [0, 30.1] -> [0, 31] + sponsor [30.2, 60] -> [31, 60]
    const resCrossRound = injectViewUniteViewProgress(emptyReply, [
      { start: 0, end: 30.1, category: 'intro', videoDuration: 120 },
      { start: 30.2, end: 60, category: 'sponsor', videoDuration: 120 },
      { start: 60, end: 75, category: 'interaction', videoDuration: 120 },
      { start: 100, end: 125, category: 'outro', videoDuration: 120 },
    ]);
    expect(resCrossRound.changed).toBe(true);
    const vpCross = decodeFields(
      getLastBytes(decodeFields(getLastBytes(decodeFields(resCrossRound.payload), 1)!), 2)!
    );
    const ptsCross = vpCross
      .filter((f) => f.fieldNumber === 1)
      .map((f) => {
        const pf = decodeFields(f.bytes!);
        return {
          from: Number(getLastVarint(pf, 2)),
          to: Number(getLastVarint(pf, 3)),
          content: getLastString(pf, 4),
        };
      });
    expect(ptsCross).toEqual([
      { from: 0, to: 31, content: '🩵 片头' },
      { from: 31, to: 60, content: '🟢 赞助广告' },
      { from: 60, to: 75, content: '🟣 三连提醒' },
      { from: 75, to: 100, content: '正片' },
      { from: 100, to: 120, content: '🔵 片尾' },
    ]);

    // All-out-of-bounds segments produce changed: false without mutating payload
    const resOob = injectViewUniteViewProgress(emptyReply, [
      { start: 110, end: 120, category: 'sponsor', videoDuration: 100 },
    ]);
    expect(resOob.changed).toBe(false);
    expect(resOob.payload).toBe(emptyReply);
  });

  it('injects high-visibility colored DmSegMobile airborne danmaku (fontsize=36, mode=1, weight=10, attr=1048576) and optional returnJump', () => {
    const segments = [
      { start: 30, end: 60, category: 'sponsor' }, // long (30s) -> 3 reminders: 30000, 36000, 42000; return @ 60000 (seg1)
      { start: 100, end: 105, category: 'interaction' }, // short (5s) -> 1 reminder: 100000; return @ 105000 (seg1)
      { start: 358, end: 380, category: 'selfpromo' }, // crosses 360s -> 358000 in seg1; 364000, 370000 & return @ 380000 in seg2
    ];
    const baseReply = encodeFields([makeMessageField(1, [makeStringField(7, '原有弹幕')])]);

    const seg1 = injectDmSegMobile(baseReply, segments, 1, '123456', 1700000000);
    expect(seg1.changed).toBe(true);
    const elems1 = decodeFields(seg1.payload).filter((f) => f.fieldNumber === 1);
    // Default returnJump=false: 1 original + 3 (seg0) + 1 (seg1) + 1 (seg2 @ 358s) = 6
    expect(elems1).toHaveLength(6);

    const injected1 = elems1.slice(1).map((f) => decodeFields(f.bytes!));
    expect(injected1.map((ef) => Number(getLastVarint(ef, 2)))).toEqual([
      30000, 36000, 42000, 100000, 358000,
    ]);
    // Every injected danmaku has unique deterministic id, mode=1, fontsize=36, weight=10, attr=1048576
    const ids1 = new Set(injected1.map((ef) => getLastVarint(ef, 1)!.toString()));
    expect(ids1.size).toBe(5);
    const expectedColors = [65382n, 65382n, 65382n, 16738047n, 16772608n];
    for (let i = 0; i < injected1.length; i += 1) {
      const ef = injected1[i]!;
      expect(getLastVarint(ef, 3)).toBe(1n); // mode = 1 (scrolling)
      expect(getLastVarint(ef, 4)).toBe(36n); // fontsize = 36 (large)
      expect(getLastVarint(ef, 5)).toBe(expectedColors[i]);
      expect(getLastVarint(ef, 9)).toBe(10n); // weight = 10
      expect(getLastVarint(ef, 13)).toBe(1048576n); // attr = 1 << 20
      expect(getLastVarint(ef, 25)).toBe(1n);
      expect(getLastVarint(ef, 26)).toBe(123456n);
      expect(getLastVarint(ef, 27)).toBe(1n);
    }
    expect(getLastString(injected1[0]!, 7)).toBe('【🪂空降 ▸ 🟢赞助广告】点此跳至 01:00 ⏩');
    expect(getLastString(injected1[3]!, 7)).toBe('【🪂空降 ▸ 🟣三连提醒】点此跳至 01:45 ⏩');
    expect(getLastString(injected1[4]!, 7)).toBe('【🪂空降 ▸ 🟡自我推广】点此跳至 06:20 ⏩');
    expect(getLastString(injected1[0]!, 10)).toBe('airborne:60000');
    expect(getLastString(injected1[3]!, 10)).toBe('airborne:105000');
    expect(getLastString(injected1[4]!, 10)).toBe('airborne:380000');

    const seg2 = injectDmSegMobile(baseReply, segments, 2, '123456', 1700000000);
    expect(seg2.changed).toBe(true);
    const elems2 = decodeFields(seg2.payload).filter((f) => f.fieldNumber === 1);
    // 1 original + 2 reminders from cross-boundary segment (364000, 370000)
    expect(elems2).toHaveLength(3);
    const injected2 = elems2.slice(1).map((f) => decodeFields(f.bytes!));
    expect(injected2.map((ef) => Number(getLastVarint(ef, 2)))).toEqual([364000, 370000]);
    expect(getLastString(injected2[0]!, 10)).toBe('airborne:380000');

    const seg3 = injectDmSegMobile(baseReply, segments, 3, '123456', 1700000000);
    expect(seg3.changed).toBe(false);

    // Idempotency: re-injecting the same segments onto already-injected payload must not duplicate elems
    const seg1Again = injectDmSegMobile(seg1.payload, segments, 1, '123456', 1700000000);
    expect(seg1Again.changed).toBe(false);
    expect(decodeFields(seg1Again.payload).filter((f) => f.fieldNumber === 1)).toHaveLength(6);

    // Optional returnJump=true: injects 1 return-jump danmaku at endMs in its 6-min window
    const seg1Ret = injectDmSegMobile(baseReply, segments, 1, '123456', 1700000000, { returnJump: true });
    expect(seg1Ret.changed).toBe(true);
    const elems1Ret = decodeFields(seg1Ret.payload).filter((f) => f.fieldNumber === 1).slice(1).map((f) => decodeFields(f.bytes!));
    // 5 forward + 2 return (60000 & 105000; 380000 belongs to seg2!) = 7
    expect(elems1Ret).toHaveLength(7);
    const retIds1 = new Set(elems1Ret.map((ef) => getLastVarint(ef, 1)!.toString()));
    expect(retIds1.size).toBe(7);
    const retOnly1 = elems1Ret.filter((ef) => (getLastString(ef, 7) ?? '').startsWith('【↩回看'));
    expect(retOnly1).toHaveLength(2);
    expect(Number(getLastVarint(retOnly1[0]!, 2))).toBe(60000);
    expect(getLastVarint(retOnly1[0]!, 4)).toBe(36n);
    expect(getLastVarint(retOnly1[0]!, 5)).toBe(65382n);
    expect(getLastString(retOnly1[0]!, 7)).toBe('【↩回看 ▸ 🟢赞助广告起点】点此回到 00:30');
    expect(getLastString(retOnly1[0]!, 10)).toBe('airborne:30000');
    expect(Number(getLastVarint(retOnly1[1]!, 2))).toBe(105000);
    expect(getLastVarint(retOnly1[1]!, 5)).toBe(16738047n);
    expect(getLastString(retOnly1[1]!, 7)).toBe('【↩回看 ▸ 🟣三连提醒起点】点此回到 01:40');
    expect(getLastString(retOnly1[1]!, 10)).toBe('airborne:100000');

    // Cross-window return jump lands in seg2 at 380000 -> airborne:358000
    const seg2Ret = injectDmSegMobile(baseReply, segments, 2, '123456', 1700000000, { returnJump: true });
    expect(seg2Ret.changed).toBe(true);
    const elems2Ret = decodeFields(seg2Ret.payload).filter((f) => f.fieldNumber === 1).slice(1).map((f) => decodeFields(f.bytes!));
    expect(elems2Ret).toHaveLength(3); // 364000, 370000 forward + 380000 return
    const retOnly2 = elems2Ret.filter((ef) => (getLastString(ef, 7) ?? '').startsWith('【↩回看'));
    expect(retOnly2).toHaveLength(1);
    expect(Number(getLastVarint(retOnly2[0]!, 2))).toBe(380000);
    expect(getLastVarint(retOnly2[0]!, 5)).toBe(16772608n);
    expect(getLastString(retOnly2[0]!, 7)).toBe('【↩回看 ▸ 🟡自我推广起点】点此回到 05:58');
    expect(getLastString(retOnly2[0]!, 10)).toBe('airborne:358000');

    // Exact 360s boundary (end=360 -> endMs=360000 belongs to seg2, not seg1)
    const boundarySegs = [{ start: 30, end: 360, category: 'outro' }];
    const bSeg1 = injectDmSegMobile(baseReply, boundarySegs, 1, '123456', 1700000000, { returnJump: true });
    const bElems1 = decodeFields(bSeg1.payload).filter((f) => f.fieldNumber === 1).slice(1).map((f) => decodeFields(f.bytes!));
    expect(bElems1.filter((ef) => (getLastString(ef, 7) ?? '').startsWith('【↩回看'))).toHaveLength(0);
    const bSeg2 = injectDmSegMobile(baseReply, boundarySegs, 2, '123456', 1700000000, { returnJump: true });
    expect(bSeg2.changed).toBe(true);
    const bElems2 = decodeFields(bSeg2.payload).filter((f) => f.fieldNumber === 1).slice(1).map((f) => decodeFields(f.bytes!));
    expect(bElems2).toHaveLength(1);
    expect(Number(getLastVarint(bElems2[0]!, 2))).toBe(360000);
    expect(getLastVarint(bElems2[0]!, 5)).toBe(6333946n);
    expect(getLastString(bElems2[0]!, 10)).toBe('airborne:30000');

    // Idempotency with returnJump=true
    const seg1RetAgain = injectDmSegMobile(seg1Ret.payload, segments, 1, '123456', 1700000000, { returnJump: true });
    expect(seg1RetAgain.changed).toBe(false);
    expect(decodeFields(seg1RetAgain.payload).filter((f) => f.fieldNumber === 1)).toHaveLength(8);

    // P2 regression: videoDuration clamping for forward & returnJump danmaku
    // 1) [90, 110] with videoDuration=100 -> clamped to [90, 100]; forward targets 100000 (01:40);
    //    returnJump placed at 99000 (1s before video end, strictly inside playable timeline) -> airborne:90000
    // 2) [110, 120] with videoDuration=100 -> completely out-of-bounds, skipped entirely!
    const clampedSegs = [
      { start: 90, end: 110, category: 'outro', videoDuration: 100 },
      { start: 110, end: 120, category: 'sponsor', videoDuration: 100 },
    ];
    const clampedRes = injectDmSegMobile(baseReply, clampedSegs, 1, '123456', 1700000000, { returnJump: true });
    expect(clampedRes.changed).toBe(true);
    const clampedElems = decodeFields(clampedRes.payload).filter((f) => f.fieldNumber === 1).slice(1).map((f) => decodeFields(f.bytes!));
    // 2 forward (90000, 96000) + 1 return (99000); [110, 120] completely skipped
    expect(clampedElems).toHaveLength(3);
    expect(Number(getLastVarint(clampedElems[0]!, 2))).toBe(90000);
    expect(getLastString(clampedElems[0]!, 10)).toBe('airborne:100000');
    expect(getLastString(clampedElems[0]!, 7)).toBe('【🪂空降 ▸ 🔵片尾】点此跳至 01:40 ⏩');
    expect(Number(getLastVarint(clampedElems[1]!, 2))).toBe(96000);
    expect(getLastString(clampedElems[1]!, 10)).toBe('airborne:100000');
    expect(Number(getLastVarint(clampedElems[2]!, 2))).toBe(99000);
    expect(getLastString(clampedElems[2]!, 10)).toBe('airborne:90000');
    expect(getLastString(clampedElems[2]!, 7)).toBe('【↩回看 ▸ 🔵片尾起点】点此回到 01:30');

    // Pure out-of-bounds segment returns changed: false (zero forward, zero return)
    const pureOob = injectDmSegMobile(
      baseReply,
      [{ start: 110, end: 120, category: 'sponsor', videoDuration: 100 }],
      1,
      '123456',
      1700000000,
      { returnJump: true }
    );
    expect(pureOob.changed).toBe(false);

    // 3) [350, 380] with videoDuration=359 -> clamped to [350, 359]:
    //    seg1 gets forward (350000, 356000 -> airborne:359000, 05:59) + return @ 358000 -> airborne:350000;
    //    seg2 (non-existent 2nd 6-min window) gets NOTHING (changed: false)!
    const overhang359 = [{ start: 350, end: 380, category: 'outro', videoDuration: 359 }];
    const ov359Seg1 = injectDmSegMobile(baseReply, overhang359, 1, '123456', 1700000000, { returnJump: true });
    expect(ov359Seg1.changed).toBe(true);
    const ov359Elems1 = decodeFields(ov359Seg1.payload).filter((f) => f.fieldNumber === 1).slice(1).map((f) => decodeFields(f.bytes!));
    expect(ov359Elems1.map((ef) => Number(getLastVarint(ef, 2)))).toEqual([350000, 356000, 358000]);
    expect(getLastString(ov359Elems1[0]!, 10)).toBe('airborne:359000');
    expect(getLastString(ov359Elems1[0]!, 7)).toBe('【🪂空降 ▸ 🔵片尾】点此跳至 05:59 ⏩');
    expect(getLastString(ov359Elems1[2]!, 10)).toBe('airborne:350000');
    expect(getLastString(ov359Elems1[2]!, 7)).toBe('【↩回看 ▸ 🔵片尾起点】点此回到 05:50');
    const ov359Seg2 = injectDmSegMobile(baseReply, overhang359, 2, '123456', 1700000000, { returnJump: true });
    expect(ov359Seg2.changed).toBe(false);

    // 4) [350, 365] with exact 6-minute videoDuration=360 -> return lands at 359000 in seg1, NOT seg2!
    const exact360 = [{ start: 350, end: 365, category: 'outro', videoDuration: 360 }];
    const ex360Seg1 = injectDmSegMobile(baseReply, exact360, 1, '123456', 1700000000, { returnJump: true });
    const ex360Elems1 = decodeFields(ex360Seg1.payload).filter((f) => f.fieldNumber === 1).slice(1).map((f) => decodeFields(f.bytes!));
    expect(ex360Elems1.map((ef) => Number(getLastVarint(ef, 2)))).toEqual([350000, 356000, 359000]);
    expect(getLastString(ex360Elems1[0]!, 10)).toBe('airborne:360000');
    expect(getLastString(ex360Elems1[2]!, 10)).toBe('airborne:350000');
    expect(injectDmSegMobile(baseReply, exact360, 2, '123456', 1700000000, { returnJump: true }).changed).toBe(false);
  });

  it('uses fixed 32-slot trace keys with Loon null-delete contract, conflict tombstones, write-failure fallback, and 130-request physical bound', async () => {
    // Strict Loon persistent storage contract adapter:
    // - write(str, key) stores string (including "" — empty string does NOT delete key!)
    // - ONLY write(null, key) or write(undefined, key) physically deletes the key
    // - no automatic TTL
    const backing: Record<string, string> = Object.create(null);
    let failStringWrites = false;
    const prevStore = globalThis.$persistentStore;
    const prevNotify = globalThis.$notification;
    const prevHttp = globalThis.$httpClient;
    globalThis.$persistentStore = {
      read: (k: string) => (Object.prototype.hasOwnProperty.call(backing, k) ? backing[k] : null),
      write: (v: string | null | undefined, k?: string) => {
        if (!k) return false;
        if (v === null || v === undefined) {
          delete backing[k];
          return true;
        }
        if (failStringWrites) return false;
        backing[k] = String(v);
        return true;
      },
    };
    try {
      expect(extractValidTraceId({ 'X-Bili-Trace-Id': '1cd031bade6b1512abcdef1234567890' })).toBe(
        '1cd031bade6b1512abcdef1234567890'
      );
      expect(extractValidTraceId({ 'x-bili-trace-id': 'short' })).toBeNull();
      expect(extractValidTraceId({ 'x-bili-trace-id': 'a'.repeat(129) })).toBeNull();
      expect(extractValidTraceId({ 'x-bili-trace-id': 'bad trace id' })).toBeNull();

      // Pathname extraction must strip query/hash so paths inside query params cannot spoof endpoint kind
      expect(
        extractUrlPathname(
          'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress?next=/bilibili.community.service.dm.v1.DM/DmSegMobile#frag'
        )
      ).toBe('/bilibili.app.viewunite.v1.View/ViewProgress');

      const idA = { aid: '170001', bvid: 'BV17x411w7KC', cid: '1001', segmentIndex: 1 };
      const idB = { aid: '455017605', bvid: 'BV1Q541167Qg', cid: '2002', segmentIndex: 1 };

      // 1) Two interleaved trace IDs store and consume cleanly under fixed slot keys
      recordTraceIdentity('view_progress', 'trace-ind-11111111', idA, 1000);
      recordTraceIdentity('view_progress', 'trace-ind-22222222', idB, 1001);
      expect(makeTraceStorageKey('view_progress', 'trace-ind-11111111').startsWith(TRACE_SLOT_PREFIX)).toBe(true);
      expect(consumeTraceIdentity('dm_seg', 'trace-ind-11111111', 2000)).toBeNull();
      expect(consumeTraceIdentity('view_progress', 'trace-ind-22222222', 2000)).toEqual(idB);
      expect(consumeTraceIdentity('view_progress', 'trace-ind-11111111', 2000)).toEqual(idA);
      // Consumed tombstone wipes identity fields (no aid/bvid/cid left in slot)
      const slotAfterConsume = backing[makeTraceStorageKey('view_progress', 'trace-ind-11111111')] ?? '';
      expect(slotAfterConsume).not.toContain('BV17x411w7KC');
      expect(consumeTraceIdentity('view_progress', 'trace-ind-11111111', 2001)).toBeNull();

      // 2) Legitimate retry with identical identity before consumption succeeds
      recordTraceIdentity('view_progress', 'trace-retry-1234', idA, 5000);
      recordTraceIdentity('view_progress', 'trace-retry-1234', idA, 5100);
      expect(consumeTraceIdentity('view_progress', 'trace-retry-1234', 5200)).toEqual(idA);

      // 3) Conflicting identity on same traceId wipes identity and poisons with conflict tombstone
      recordTraceIdentity('view_progress', 'trace-conflict-1', idA, 10000);
      recordTraceIdentity('view_progress', 'trace-conflict-1', idB, 10100);
      expect(backing[makeTraceStorageKey('view_progress', 'trace-conflict-1')] ?? '').not.toContain('BV17x411w7KC');
      expect(backing[makeTraceStorageKey('view_progress', 'trace-conflict-1')] ?? '').not.toContain('BV1Q541167Qg');
      expect(consumeTraceIdentity('view_progress', 'trace-conflict-1', 10200)).toBeNull();

      // 4) Conflict when string storeWrite fails falls back to storeDelete so stale idA is erased!
      recordTraceIdentity('view_progress', 'trace-conflict-fw', idA, 15000);
      failStringWrites = true;
      recordTraceIdentity('view_progress', 'trace-conflict-fw', idB, 15100);
      failStringWrites = false;
      expect(consumeTraceIdentity('view_progress', 'trace-conflict-fw', 15200)).toBeNull();

      // 5) Reuse of same traceId after consumption also poisons with conflict tombstone
      recordTraceIdentity('view_progress', 'trace-post-reuse', idA, 20000);
      expect(consumeTraceIdentity('view_progress', 'trace-post-reuse', 20100)).toEqual(idA);
      recordTraceIdentity('view_progress', 'trace-post-reuse', idA, 20200);
      expect(consumeTraceIdentity('view_progress', 'trace-post-reuse', 20300)).toBeNull();

      // 6) TTL expiry (60s) physically deletes expired slot on read, & future skew (> now + 5000ms) rejected
      recordTraceIdentity('dm_seg', 'trace-ttl-12345', idA, 30000);
      expect(consumeTraceIdentity('dm_seg', 'trace-ttl-12345', 90001)).toBeNull();
      recordTraceIdentity('dm_seg', 'trace-future-123', idA, 50000);
      expect(consumeTraceIdentity('dm_seg', 'trace-future-123', 40000)).toBeNull();

      // 7) storeWrite failure during consume MUST return null to enforce strict single-use
      recordTraceIdentity('view_progress', 'trace-writefail1', idA, 100000);
      failStringWrites = true;
      expect(consumeTraceIdentity('view_progress', 'trace-writefail1', 100100)).toBeNull();
      failStringWrites = false;

      // 8) 130-request physical bound & full physical garbage-collection under strict Loon contract
      for (const k of Object.keys(backing)) delete backing[k];
      const t0 = 1_000_000;
      for (let i = 0; i < 130; i += 1) {
        recordTraceIdentity(
          'view_progress',
          `trace-burst-${String(i).padStart(4, '0')}`,
          { aid: String(170001 + i), bvid: 'BV17x411w7KC', cid: String(1000 + i), segmentIndex: 1 },
          t0
        );
      }
      const keysAfter130 = Object.keys(backing);
      expect(keysAfter130.every((k) => k.startsWith(TRACE_SLOT_PREFIX))).toBe(true);
      expect(keysAfter130.length).toBeLessThanOrEqual(TRACE_SLOT_COUNT);
      expect(keysAfter130.filter((k) => backing[k] === '')).toHaveLength(0);
      let totalRecordsAfter130 = 0;
      for (const k of keysAfter130) {
        const slotObj = JSON.parse(backing[k]!) as { e: unknown[]; r?: number };
        expect(Array.isArray(slotObj.e)).toBe(true);
        expect(slotObj.e.length).toBeLessThanOrEqual(2);
        totalRecordsAfter130 += slotObj.e.length;
      }
      expect(totalRecordsAfter130).toBeLessThanOrEqual(64);

      // Advance +60_001ms and record 1 new request -> all 31 other slots (both e and r) expired and physically deleted;
      // only 1 key & 1 record remain, with no active r window
      const t1 = t0 + 60_001;
      recordTraceIdentity('view_progress', 'trace-fresh-9999', idB, t1);
      const keysAfterExpiry = Object.keys(backing);
      expect(keysAfterExpiry).toHaveLength(1);
      expect(keysAfterExpiry.filter((k) => backing[k] === '')).toHaveLength(0);
      const survivingSlot = JSON.parse(backing[keysAfterExpiry[0]!]!) as {
        e: Array<Record<string, unknown>>;
        r?: number;
      };
      expect(survivingSlot.r).toBeUndefined();
      expect(survivingSlot.e).toHaveLength(1);
      expect(survivingSlot.e[0]?.k).toBe('view_progress:trace-fresh-9999');

      // Advance +2_000_000ms and read that expired trace -> returns null AND physically deletes the last slot (0 keys!)
      const t2 = t1 + 2_000_000;
      expect(consumeTraceIdentity('view_progress', 'trace-fresh-9999', t2)).toBeNull();
      expect(Object.keys(backing)).toHaveLength(0);

      // 9) Notify dedup ordering: when $notification is missing (notify returns false), dedup is NOT recorded
      globalThis.$notification = undefined;
      globalThis.$httpClient = {
        get: (_opts, cb) => {
          cb(
            null,
            { status: 200, headers: {} },
            JSON.stringify([{ actionType: 'skip', category: 'sponsor', segment: [10, 25], cid: '1001' }])
          );
        },
      };
      const reqBodyA = wrapGrpcFrame(encodeFields([makeVarintField(1, 170001n), makeVarintField(2, 1001n)]), 0);
      const logger = createLogger('off');
      await handleSponsorBlockResponse(
        'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        reqBodyA,
        new Uint8Array(0),
        { ...DEFAULT_CONFIG, bsbNotify: true },
        logger,
        undefined,
        200000
      );
      expect(backing['bsb:notify:v1']).toBeUndefined();

      // Now once $notification is available, notification fires and dedup IS recorded
      const posted: Array<{ title: string; subtitle: string; content: string }> = [];
      globalThis.$notification = {
        post: (title, subtitle, content) => posted.push({ title, subtitle, content }),
      };
      await handleSponsorBlockResponse(
        'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress',
        reqBodyA,
        new Uint8Array(0),
        { ...DEFAULT_CONFIG, bsbNotify: true },
        logger,
        undefined,
        201000
      );
      expect(posted).toHaveLength(1);
      expect(posted[0]?.content).toContain('🟢 赞助广告 00:10→00:25');
      expect(backing['bsb:notify:v1']).toContain('BV17x411w7KC:1001');
    } finally {
      globalThis.$persistentStore = prevStore;
      globalThis.$notification = prevNotify;
      globalThis.$httpClient = prevHttp;
    }
  });
});
