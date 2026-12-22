import { findSampleUposUrlFromJson, optimizePlayUrlJson } from '../cdn/optimizer.js';
import { resolvePreferredCdnHosts } from '../cdn/probe.js';
import { createLogger, parseArguments, safeDone } from '../loon/runtime.js';
import { handleReplyJson } from '../handlers/comment.js';
import {
  handleCommercialMaterialEmptyJson,
  handleFeedIndexJson,
  handleFeedStoryJson,
  handlePgcActivityMaterialJson,
  handlePgcChannelJson,
} from '../handlers/feed.js';
import { handlePgcSeasonJson } from '../handlers/player.js';
import { handleSplashJson } from '../handlers/splash.js';
import { handleTeenagerJson } from '../handlers/teenager.js';

async function main(): Promise<void> {
  const config = parseArguments(typeof $argument !== 'undefined' ? $argument : undefined);
  const logger = createLogger(config.logLevel, 'BiliJson');

  try {
    const url = typeof $request !== 'undefined' && typeof $request.url === 'string' ? $request.url : '';
    const status = typeof $response !== 'undefined' ? $response.status : undefined;
    const rawBody = typeof $response !== 'undefined' ? $response.body : undefined;

    if (!url || (typeof status === 'number' && status !== 200)) {
      safeDone({});
      return;
    }
    if (typeof rawBody !== 'string' || rawBody.length === 0) {
      safeDone({});
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      safeDone({});
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      safeDone({});
      return;
    }

    const json = parsed as Record<string, unknown>;
    let changed = false;

    if (/\/x\/v2\/account\/(?:mode\/status|teenagers\/status)(?:\?|$)/.test(url)) {
      if (config.removeTeenagerPopup) {
        changed = handleTeenagerJson(url, json);
        if (changed) logger.info('Cleared teenager mode popup (JSON)');
      }
    } else if (/\/x\/v2\/splash\/(?:list|show|brand\/list|event\/list2)(?:\?|$)/.test(url)) {
      if (config.removeSplashAd) {
        changed = handleSplashJson(json);
        if (changed) logger.info('Cleared splash ads (JSON)');
      }
    } else if (/\/x\/v2\/feed\/index\/story(?:\?|$)/.test(url)) {
      if (config.removeFeedAd) {
        changed = handleFeedStoryJson(json);
        if (changed) logger.info('Filtered story feed ads (JSON)');
      }
    } else if (/\/x\/v2\/feed\/index(?:\?|$)/.test(url)) {
      if (config.removeFeedAd) {
        changed = handleFeedIndexJson(json);
        if (changed) logger.info('Filtered home feed index ads (JSON)');
      }
    } else if (/\/(?:pgc\/page\/channel|ogv\/page\/v2\/(?:bangumi|cinema))(?:\?|$)/.test(url)) {
      if (config.removeFeedAd) {
        changed = handlePgcChannelJson(json);
        if (changed) logger.info('Cleaned PGC/OGV channel tip & promo banners (JSON)');
      }
    } else if (/\/pgc\/activity\/deliver\/material\/receive(?:\?|$)/.test(url)) {
      if (config.removeFeedAd) {
        changed = handlePgcActivityMaterialJson(json);
        if (changed) logger.info('Suppressed PGC activity popup material (JSON)');
      }
    } else if (/\/x\/(?:vip\/ads\/materials|resource\/top\/activity)(?:\?|$)/.test(url)) {
      if (config.removeFeedAd) {
        changed = handleCommercialMaterialEmptyJson(json);
        if (changed) logger.info('Cleared VIP/top activity ad materials (JSON)');
      }
    } else if (/\/pgc\/view\/v2\/app\/season(?:\?|$)/.test(url)) {
      if (config.removePauseAd) {
        changed = handlePgcSeasonJson(json);
        if (changed) logger.info('Removed PGC season payment promo banner (JSON)');
      }
    } else if (/\/x\/v2\/reply(?:\/main)?(?:\?|$)/.test(url)) {
      if (config.removeCommentAd) {
        changed = handleReplyJson(json);
        if (changed) logger.info('Cleaned comment top ads (JSON)');
      }
    } else if (
      /\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/(?:web|api)\/playurl)(?:\?|$)/.test(url)
    ) {
      if (config.enableCdnOptimize) {
        const sampleUrl = findSampleUposUrlFromJson(json);
        const preferredHosts = await resolvePreferredCdnHosts(config, logger, {
          sampleUposUrl: sampleUrl,
        });
        changed = optimizePlayUrlJson(json, { preferredHosts });
        if (changed) {
          logger.info(
            `Optimized JSON playurl CDN streams${preferredHosts[0] ? ` (preferred=${preferredHosts[0]})` : ''}`
          );
        }
      }
    }

    if (changed) {
      safeDone({ body: JSON.stringify(json) });
      return;
    }
  } catch (err) {
    logger.error('JSON handler error:', err);
  }

  safeDone({});
}

main().catch((err) => {
  try {
    console.log(`[BiliJson][ERROR] Unhandled failure: ${String(err)}`);
  } catch {
    // ignore
  }
  safeDone({});
});
