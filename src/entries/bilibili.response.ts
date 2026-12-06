import { createLogger, parseArguments, safeDone } from '../loon/runtime.js';
import { buildEmptyGrpcFrame, unwrapGrpcFrame, wrapGrpcFrame } from '../proto/grpc.js';
import { handleReplyMainListGrpc } from '../handlers/comment.js';
import { handleDynamicGrpc, handlePopularGrpc } from '../handlers/feed.js';
import {
  buildEmptyPlayerOverlayPayload,
  handleDmViewGrpc,
  handleLegacyRelatesFeedGrpc,
  handleLegacyViewGrpc,
  handlePlayViewUniteGrpc,
  handleViewUniteAIRelateAsyncGrpc,
  handleViewUniteRelatesFeedGrpc,
  handleViewUniteViewGrpc,
} from '../handlers/player.js';
import { buildEmptySplashPayload } from '../handlers/splash.js';
import { extractUrlPathname, handleSponsorBlockResponse } from '../handlers/sponsorblock.js';
import { buildTeenagerModeStatusPayload } from '../handlers/teenager.js';

async function main(): Promise<void> {
  const config = parseArguments(typeof $argument !== 'undefined' ? $argument : undefined);
  const logger = createLogger(config.logLevel, 'BiliResp');

  try {
    const url = typeof $request !== 'undefined' && typeof $request.url === 'string' ? $request.url : '';
    const status = typeof $response !== 'undefined' ? $response.status : undefined;
    const rawBody = typeof $response !== 'undefined' ? $response.body : undefined;

    if (!url) {
      safeDone({});
      return;
    }

    const frame = unwrapGrpcFrame(rawBody, status);
    if (!frame) {
      logger.debug(`Pass-through non-gRPC/empty/non-200 response for ${url}`);
      safeDone({});
      return;
    }

    // 1. Teenager Mode Popup (gRPC)
    if (url.includes('/bilibili.app.interface.v1.Teenagers/ModeStatus')) {
      if (!config.removeTeenagerPopup) {
        safeDone({});
        return;
      }
      const out = wrapGrpcFrame(buildTeenagerModeStatusPayload(), frame.compressedFlag, frame.trailing);
      logger.info('Cleared teenager mode popup (gRPC)');
      safeDone({ body: out });
      return;
    }

    // 2. Splash Ads (gRPC)
    if (url.includes('/bilibili.app.splash.v1.Splash/List')) {
      if (!config.removeSplashAd) {
        safeDone({});
        return;
      }
      const out = wrapGrpcFrame(buildEmptySplashPayload(), frame.compressedFlag, frame.trailing);
      logger.info('Cleared splash ads (gRPC)');
      safeDone({ body: out });
      return;
    }

    // 3. Home / Popular / Dynamic Feeds (gRPC)
    if (/\/bilibili\.app\.show\.(?:popular\.)?v1\.Popular\/Index(?:\?|$)/.test(url)) {
      if (!config.removeFeedAd) {
        safeDone({});
        return;
      }
      const res = handlePopularGrpc(frame.payload);
      if (res.changed) {
        logger.info('Filtered popular feed ads (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    if (/\/bilibili\.app\.dynamic\.v2\.Dynamic\/(?:DynAll|DynVideo)(?:\?|$)/.test(url)) {
      if (!config.removeFeedAd) {
        safeDone({});
        return;
      }
      const res = handleDynamicGrpc(frame.payload);
      if (res.changed) {
        logger.info('Filtered dynamic feed ads (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    // 4. Video Pause Ads & Player Commercial Overlays (gRPC)
    if (
      url.includes('/bilibili.app.viewunite.v1.View/PlayPause') ||
      url.includes('/bilibili.app.viewunite.v1.View/ViewEndPage') ||
      url.includes('/bilibili.app.view.v1.View/TFInfo')
    ) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const out = buildEmptyGrpcFrame(frame.compressedFlag, frame.trailing);
      // Ensure buildEmptyPlayerOverlayPayload stays linked & explicit
      if (buildEmptyPlayerOverlayPayload().length === 0) {
        logger.info(`Cleared player pause/overlay ad (${url})`);
        safeDone({ body: out });
        return;
      }
    }

    if (/\/bilibili\.app\.viewunite\.v1\.View\/View(?:\?|$)/.test(url)) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const res = handleViewUniteViewGrpc(frame.payload);
      if (res.changed) {
        logger.info('Cleaned viewunite ViewReply ads (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    if (url.includes('/bilibili.app.viewunite.v1.View/AIRelateAsync')) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const res = handleViewUniteAIRelateAsyncGrpc(frame.payload);
      if (res.changed) {
        logger.info('Cleaned viewunite AIRelateAsync ads (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    if (url.includes('/bilibili.app.viewunite.v1.View/RelatesFeed')) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const res = handleViewUniteRelatesFeedGrpc(frame.payload);
      if (res.changed) {
        logger.info('Cleaned viewunite RelatesFeed ads (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    if (/\/bilibili\.app\.view\.v1\.View\/View(?:\?|$)/.test(url)) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const res = handleLegacyViewGrpc(frame.payload);
      if (res.changed) {
        logger.info('Cleaned legacy view.v1 ViewReply ads (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    if (url.includes('/bilibili.app.view.v1.View/RelatesFeed')) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const res = handleLegacyRelatesFeedGrpc(frame.payload);
      if (res.changed) {
        logger.info('Cleaned legacy view.v1 RelatesFeed ads (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    if (url.includes('/bilibili.app.playerunite.v1.Player/PlayViewUnite')) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const res = handlePlayViewUniteGrpc(frame.payload);
      if (res.changed) {
        logger.info('Removed PlayViewUnite prompt_bar (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    if (url.includes('/bilibili.community.service.dm.v1.DM/DmView')) {
      if (!config.removePauseAd) {
        safeDone({});
        return;
      }
      const res = handleDmViewGrpc(frame.payload);
      if (res.changed) {
        logger.info('Cleaned DmView commercial overlays (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    // 5. Comment Top Ads (gRPC)
    if (url.includes('/bilibili.main.community.reply.v1.Reply/MainList')) {
      if (!config.removeCommentAd) {
        safeDone({});
        return;
      }
      const res = handleReplyMainListGrpc(frame.payload);
      if (res.changed) {
        logger.info('Cleaned Reply MainList commercial slots (gRPC)');
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }

    // 6. SponsorBlock (gRPC ViewProgress & DmSegMobile)
    const pathname = extractUrlPathname(url);
    if (
      pathname === '/bilibili.app.viewunite.v1.View/ViewProgress' ||
      pathname === '/bilibili.app.view.v1.View/ViewProgress' ||
      pathname === '/bilibili.community.service.dm.v1.DM/DmSegMobile'
    ) {
      const res = await handleSponsorBlockResponse(
        url,
        $request?.body,
        frame.payload,
        config,
        logger,
        $request?.headers
      );
      if (res.changed) {
        logger.info(`Injected SponsorBlock data for ${url}`);
        safeDone({ body: wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing) });
        return;
      }
      safeDone({});
      return;
    }
  } catch (err) {
    logger.error('Response handler error:', err);
  }

  safeDone({});
}

main().catch((err) => {
  try {
    console.log(`[BiliResp][ERROR] Unhandled failure: ${String(err)}`);
  } catch {
    // ignore
  }
  safeDone({});
});
