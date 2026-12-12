import {
  findSampleUposUrlFromGrpc,
  optimizePlayViewGrpcPayload,
} from '../cdn/optimizer.js';
import { resolvePreferredCdnHosts } from '../cdn/probe.js';
import { createLogger, parseArguments, safeDone } from '../loon/runtime.js';
import {
  boundedGunzip,
  buildEmptyGrpcFrame,
  unwrapGrpcFrame,
  wrapGrpcFrame,
  type GrpcFrame,
} from '../proto/grpc.js';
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

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v.trim();
    }
  }
  return undefined;
}

interface UnwrappedHttpGrpc {
  frame: GrpcFrame;
  /** True when the HTTP response had a non-identity Content-Encoding header that must be stripped on modified output */
  hadHttpContentEncoding: boolean;
}

function unwrapHttpAndGrpcFrame(
  rawBody: unknown,
  status: number | undefined,
  responseHeaders: Record<string, string> | undefined
): UnwrappedHttpGrpc | null {
  if (typeof status === 'number' && status !== 200) {
    return null;
  }
  if (!(rawBody instanceof Uint8Array) || rawBody.length < 5) {
    return null;
  }

  const contentEncoding = (getHeaderCaseInsensitive(responseHeaders, 'content-encoding') ?? '').toLowerCase();
  const hasHttpEncoding = contentEncoding.length > 0 && contentEncoding !== 'identity';

  let grpcBytes: Uint8Array = rawBody;
  if (hasHttpEncoding && rawBody[0] === 0x1f && rawBody[1] === 0x8b) {
    // Raw HTTP-level gzip body (Loon passed compressed bytes in binary-body-mode)
    if (!contentEncoding.includes('gzip')) {
      return null;
    }
    const decompressed = boundedGunzip(rawBody);
    if (!decompressed) {
      return null;
    }
    grpcBytes = decompressed;
  } else if (hasHttpEncoding && rawBody[0] !== 0 && rawBody[0] !== 1) {
    // Unsupported HTTP compression (e.g. br / deflate) — safely pass through untouched
    return null;
  }

  const frame = unwrapGrpcFrame(grpcBytes, status);
  if (!frame) {
    return null;
  }
  return {
    frame,
    hadHttpContentEncoding: hasHttpEncoding,
  };
}

/**
 * Builds the `$done(...)` payload for a modified binary gRPC response.
 * Keeps `headers` untouched in the common HTTP/2 case (no Content-Length / Content-Encoding),
 * and accurately updates `Content-Length` and strips stale `Content-Encoding` whenever present
 * so iOS Bilibili's HTTP/2 / gRPC client never truncates or mis-decompresses modified frames.
 */
function buildModifiedGrpcDone(
  outBody: Uint8Array,
  responseHeaders: Record<string, string> | undefined,
  stripContentEncoding: boolean
): Record<string, unknown> {
  if (!responseHeaders) {
    return { body: outBody };
  }

  let hasContentLength = false;
  let hasContentEncoding = false;
  for (const key of Object.keys(responseHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'content-length') hasContentLength = true;
    if (lower === 'content-encoding') hasContentEncoding = true;
  }

  if (!hasContentLength && !(stripContentEncoding && hasContentEncoding)) {
    return { body: outBody };
  }

  const nextHeaders: Record<string, string> = {};
  let contentLengthKey = 'content-length';
  for (const [k, v] of Object.entries(responseHeaders)) {
    const lower = k.toLowerCase();
    if (lower === 'content-length') {
      contentLengthKey = k;
      continue;
    }
    if (stripContentEncoding && lower === 'content-encoding') {
      continue;
    }
    nextHeaders[k] = v;
  }
  if (hasContentLength) {
    nextHeaders[contentLengthKey] = String(outBody.byteLength);
  }
  return { headers: nextHeaders, body: outBody };
}

async function main(): Promise<void> {
  const config = parseArguments(typeof $argument !== 'undefined' ? $argument : undefined);
  const logger = createLogger(config.logLevel, 'BiliResp');

  try {
    const url = typeof $request !== 'undefined' && typeof $request.url === 'string' ? $request.url : '';
    const status = typeof $response !== 'undefined' ? $response.status : undefined;
    const rawBody = typeof $response !== 'undefined' ? $response.body : undefined;
    const responseHeaders = typeof $response !== 'undefined' ? $response.headers : undefined;

    if (!url) {
      safeDone({});
      return;
    }

    const unwrapped = unwrapHttpAndGrpcFrame(rawBody, status, responseHeaders);
    if (!unwrapped) {
      logger.debug(`Pass-through non-gRPC/empty/non-200 response for ${url}`);
      safeDone({});
      return;
    }

    const { frame, hadHttpContentEncoding } = unwrapped;
    const doneModified = (outBody: Uint8Array): void => {
      safeDone(buildModifiedGrpcDone(outBody, responseHeaders, hadHttpContentEncoding));
    };

    // 1. Teenager Mode Popup (gRPC)
    if (url.includes('/bilibili.app.interface.v1.Teenagers/ModeStatus')) {
      if (!config.removeTeenagerPopup) {
        safeDone({});
        return;
      }
      const out = wrapGrpcFrame(buildTeenagerModeStatusPayload(), frame.compressedFlag, frame.trailing);
      logger.info('Cleared teenager mode popup (gRPC)');
      doneModified(out);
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
      doneModified(out);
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(out);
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
        return;
      }
      safeDone({});
      return;
    }

    if (url.includes('/bilibili.app.playerunite.v1.Player/PlayViewUnite')) {
      let currentPayload = frame.payload;
      let changed = false;

      if (config.removePauseAd) {
        const adRes = handlePlayViewUniteGrpc(currentPayload);
        if (adRes.changed) {
          currentPayload = adRes.payload;
          changed = true;
          logger.info('Removed PlayViewUnite prompt_bar (gRPC)');
        }
      }

      if (config.enableCdnOptimize) {
        const sampleUrl = findSampleUposUrlFromGrpc(currentPayload);
        const preferredHosts = await resolvePreferredCdnHosts(config, logger, {
          sampleUposUrl: sampleUrl,
        });
        const cdnRes = optimizePlayViewGrpcPayload(currentPayload, { preferredHosts });
        if (cdnRes.changed) {
          currentPayload = cdnRes.payload;
          changed = true;
          logger.info(
            `Optimized PlayViewUnite CDN streams${preferredHosts[0] ? ` (preferred=${preferredHosts[0]})` : ''}`
          );
        }
      }

      if (changed) {
        doneModified(wrapGrpcFrame(currentPayload, frame.compressedFlag, frame.trailing));
        return;
      }
      safeDone({});
      return;
    }

    if (
      url.includes('/bilibili.app.playurl.v1.PlayURL/PlayView') ||
      url.includes('/bilibili.pgc.gateway.player.v2.PlayURL/PlayView')
    ) {
      if (!config.enableCdnOptimize) {
        safeDone({});
        return;
      }
      const sampleUrl = findSampleUposUrlFromGrpc(frame.payload);
      const preferredHosts = await resolvePreferredCdnHosts(config, logger, {
        sampleUposUrl: sampleUrl,
      });
      const cdnRes = optimizePlayViewGrpcPayload(frame.payload, { preferredHosts });
      if (cdnRes.changed) {
        logger.info(
          `Optimized PlayView CDN streams${preferredHosts[0] ? ` (preferred=${preferredHosts[0]})` : ''}`
        );
        doneModified(wrapGrpcFrame(cdnRes.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
        doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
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
