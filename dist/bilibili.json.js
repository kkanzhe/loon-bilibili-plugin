/*
 * Bilibili Purify & SponsorBlock for Loon
 * License: MIT
 * Built from TypeScript clean-room implementation.
 */
"use strict";
(() => {
  // src/sponsorblock/categories.ts
  var DEFAULT_BSB_CATEGORIES = [
    "sponsor",
    "selfpromo",
    "intro",
    "outro",
    "interaction",
    "preview"
  ];

  // src/loon/runtime.ts
  var DEFAULT_BSB_SERVER = "https://bsb.mugendaimewtype.com";
  var DEFAULT_CONFIG = {
    removeSplashAd: true,
    removeTeenagerPopup: true,
    removeFeedAd: true,
    removePauseAd: true,
    removeCommentAd: true,
    enableSponsorBlock: true,
    bsbServer: DEFAULT_BSB_SERVER,
    bsbCategories: [...DEFAULT_BSB_CATEGORIES],
    bsbDanmakuHint: true,
    bsbReturnJump: false,
    bsbNotify: true,
    logLevel: "warn"
  };
  var KNOWN_KEYS = /* @__PURE__ */ new Set([
    "removeSplashAd",
    "removeTeenagerPopup",
    "removeFeedAd",
    "removePauseAd",
    "removeCommentAd",
    "enableSponsorBlock",
    "bsbServer",
    "bsbCategories",
    "bsbDanmakuHint",
    "bsbReturnJump",
    "bsbNotify",
    "logLevel"
  ]);
  var LOG_PRIORITY = {
    off: 0,
    error: 1,
    warn: 2,
    info: 3,
    debug: 4
  };
  function isTemplatePlaceholder(value) {
    const trimmed = value.trim();
    return trimmed.startsWith("${") && trimmed.endsWith("}") || trimmed.startsWith("{") && trimmed.endsWith("}") && !trimmed.includes(":") && !trimmed.includes("=");
  }
  function stripQuotes(value) {
    const trimmed = value.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  }
  function parseBool(value, fallback) {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (value === 1) return true;
      if (value === 0) return false;
      return fallback;
    }
    if (typeof value === "string") {
      const cleaned = stripQuotes(value);
      if (!cleaned || isTemplatePlaceholder(cleaned)) return fallback;
      const lower = cleaned.toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") return true;
      if (lower === "false" || lower === "0" || lower === "no" || lower === "off") return false;
    }
    return fallback;
  }
  function parseString(value, fallback) {
    if (typeof value !== "string") return fallback;
    const cleaned = stripQuotes(value);
    if (!cleaned || isTemplatePlaceholder(cleaned)) return fallback;
    return cleaned;
  }
  function parseLogLevel(value, fallback) {
    const s = parseString(value, fallback).toLowerCase();
    if (s === "off" || s === "error" || s === "warn" || s === "info" || s === "debug") {
      return s;
    }
    return fallback;
  }
  function parseCategories(value, fallback = DEFAULT_CONFIG.bsbCategories) {
    if (Array.isArray(value)) {
      const cleaned = value.map((item) => typeof item === "string" ? stripQuotes(item) : "").filter((item) => item.length > 0 && !isTemplatePlaceholder(item));
      return cleaned.length > 0 ? cleaned : [...fallback];
    }
    if (typeof value === "string") {
      const cleaned = stripQuotes(value);
      if (!cleaned || isTemplatePlaceholder(cleaned)) return [...fallback];
      if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
        try {
          const parsed = JSON.parse(cleaned);
          if (Array.isArray(parsed)) {
            return parseCategories(parsed, fallback);
          }
        } catch {
        }
      }
      const items = cleaned.split(",").map((part) => stripQuotes(part)).filter((part) => part.length > 0 && !isTemplatePlaceholder(part));
      return items.length > 0 ? items : [...fallback];
    }
    return [...fallback];
  }
  function safeDecodeURIComponent(input) {
    try {
      return decodeURIComponent(input);
    } catch {
      return input;
    }
  }
  function parseObjectLikeString(input) {
    const out = {};
    let body = input.trim();
    if (body.startsWith("{") && body.endsWith("}")) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
      }
      body = body.slice(1, -1).trim();
    }
    if (!body) return out;
    const knownPattern = Array.from(KNOWN_KEYS).join("|");
    const splitRegex = new RegExp(`,(?=\\s*(?:"(?:${knownPattern})"|'(?:${knownPattern})'|(?:${knownPattern})|[a-zA-Z_][a-zA-Z0-9_]*)\\s*[:=])`);
    const parts = body.split(splitRegex);
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const colonIdx = trimmed.indexOf(":");
      const eqIdx = trimmed.indexOf("=");
      let sepIdx = -1;
      if (colonIdx !== -1 && (eqIdx === -1 || colonIdx < eqIdx)) {
        sepIdx = colonIdx;
      } else if (eqIdx !== -1) {
        sepIdx = eqIdx;
      }
      if (sepIdx <= 0) continue;
      const key = stripQuotes(trimmed.slice(0, sepIdx));
      const val = stripQuotes(trimmed.slice(sepIdx + 1));
      if (key) {
        out[key] = val;
      }
    }
    return out;
  }
  function parseKeyValueString(input) {
    let body = input.trim();
    if (body.startsWith("[") && body.endsWith("]")) {
      body = body.slice(1, -1).trim();
    }
    if (!body) return {};
    if (body.startsWith("{") && body.endsWith("}")) {
      return parseObjectLikeString(body);
    }
    const out = {};
    if (body.includes("&")) {
      for (const pair of body.split("&")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = stripQuotes(safeDecodeURIComponent(pair.slice(0, eqIdx)));
        const val = stripQuotes(safeDecodeURIComponent(pair.slice(eqIdx + 1)));
        if (key) out[key] = val;
      }
      return out;
    }
    if (body.includes("=") || body.includes(":")) {
      return parseObjectLikeString(body);
    }
    return out;
  }
  function parseArguments(raw) {
    let map = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      map = raw;
    } else if (typeof raw === "string" && raw.trim().length > 0) {
      map = parseKeyValueString(raw);
    }
    return {
      removeSplashAd: parseBool(map.removeSplashAd, DEFAULT_CONFIG.removeSplashAd),
      removeTeenagerPopup: parseBool(map.removeTeenagerPopup, DEFAULT_CONFIG.removeTeenagerPopup),
      removeFeedAd: parseBool(map.removeFeedAd, DEFAULT_CONFIG.removeFeedAd),
      removePauseAd: parseBool(map.removePauseAd, DEFAULT_CONFIG.removePauseAd),
      removeCommentAd: parseBool(map.removeCommentAd, DEFAULT_CONFIG.removeCommentAd),
      enableSponsorBlock: parseBool(map.enableSponsorBlock, DEFAULT_CONFIG.enableSponsorBlock),
      bsbServer: parseString(map.bsbServer, DEFAULT_CONFIG.bsbServer),
      bsbCategories: parseCategories(map.bsbCategories, DEFAULT_CONFIG.bsbCategories),
      bsbDanmakuHint: parseBool(map.bsbDanmakuHint, DEFAULT_CONFIG.bsbDanmakuHint),
      bsbReturnJump: parseBool(map.bsbReturnJump, DEFAULT_CONFIG.bsbReturnJump),
      bsbNotify: parseBool(map.bsbNotify, DEFAULT_CONFIG.bsbNotify),
      logLevel: parseLogLevel(map.logLevel, DEFAULT_CONFIG.logLevel)
    };
  }
  function createLogger(level, prefix = "BiliPurify") {
    const threshold = LOG_PRIORITY[level] ?? LOG_PRIORITY.warn;
    const emit = (msgLevel, message, detail) => {
      if (LOG_PRIORITY[msgLevel] > threshold) return;
      const tag = `[${prefix}][${msgLevel.toUpperCase()}]`;
      if (detail !== void 0) {
        const rendered = detail instanceof Error ? `${detail.name}: ${detail.message}` : String(detail);
        console.log(`${tag} ${message} ${rendered}`);
      } else {
        console.log(`${tag} ${message}`);
      }
    };
    return {
      debug: (m, d) => emit("debug", m, d),
      info: (m, d) => emit("info", m, d),
      warn: (m, d) => emit("warn", m, d),
      error: (m, d) => emit("error", m, d)
    };
  }
  function safeDone(result) {
    if (typeof $done === "function") {
      $done(result ?? {});
    }
  }

  // src/proto/wire.ts
  var globalCodecs = globalThis;
  var cachedEncoder = typeof globalCodecs.TextEncoder === "function" ? new globalCodecs.TextEncoder() : null;
  var cachedDecoder = typeof globalCodecs.TextDecoder === "function" ? new globalCodecs.TextDecoder() : null;

  // src/handlers/comment.ts
  var COMMERCIAL_URL_PATTERN = /(?:b23\.tv\/(?:cm|mall)|gaoneng\.bilibili\.com|mall\.bilibili\.com|uland\.taobao\.com|u\.jd\.com|pinduoduo\.com|ad_cb=)/i;
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function hasCommercialUrl(text) {
    return typeof text === "string" && COMMERCIAL_URL_PATTERN.test(text);
  }
  function isCommercialJsonReply(reply) {
    if (!isRecord(reply)) return false;
    if (reply.ad_info) return true;
    const content = reply.content;
    if (!isRecord(content)) return false;
    if (typeof content.message === "string" && hasCommercialUrl(content.message)) {
      return true;
    }
    if (isRecord(content.jump_url)) {
      for (const [key, val] of Object.entries(content.jump_url)) {
        if (hasCommercialUrl(key)) return true;
        if (isRecord(val)) {
          if (typeof val.app_package_name === "string" && val.app_package_name.length > 0) {
            return true;
          }
          if (typeof val.pc_url === "string" && hasCommercialUrl(val.pc_url)) return true;
          if (typeof val.url === "string" && hasCommercialUrl(val.url)) return true;
          if (typeof val.title === "string" && hasCommercialUrl(val.title)) return true;
        }
      }
    }
    return false;
  }
  function isCommercialJsonNotice(notice) {
    if (!isRecord(notice)) return false;
    if (notice.ad_info || notice.cm) return true;
    if (typeof notice.link === "string" && hasCommercialUrl(notice.link)) return true;
    if (typeof notice.title === "string" && hasCommercialUrl(notice.title)) return true;
    if (typeof notice.content === "string" && hasCommercialUrl(notice.content)) return true;
    return false;
  }
  function isCommercialJsonSubjectTopCard(card) {
    if (!isRecord(card)) return false;
    if (card.type === 3 || card.type === 5 || card.type === "cm" || card.type === "operation") {
      return true;
    }
    if (card.cm || card.ad_info) return true;
    return false;
  }
  function handleReplyJson(json) {
    if (!isRecord(json.data)) {
      return false;
    }
    const data = json.data;
    let changed = false;
    if ("cm" in data) {
      delete data.cm;
      changed = true;
    }
    if ("cm_info" in data) {
      delete data.cm_info;
      changed = true;
    }
    if (Array.isArray(data.subject_top_cards)) {
      const before = data.subject_top_cards.length;
      const filteredCards = data.subject_top_cards.filter(
        (card) => !isCommercialJsonSubjectTopCard(card)
      );
      data.subject_top_cards = filteredCards;
      if (filteredCards.length !== before) {
        changed = true;
      }
    }
    if ("notice" in data && isCommercialJsonNotice(data.notice)) {
      delete data.notice;
      changed = true;
    }
    if (Array.isArray(data.top_replies)) {
      const before = data.top_replies.length;
      const filteredReplies = data.top_replies.filter((reply) => !isCommercialJsonReply(reply));
      data.top_replies = filteredReplies;
      if (filteredReplies.length !== before) {
        changed = true;
      }
    }
    if (isRecord(data.top) && isCommercialJsonReply(data.top.upper)) {
      data.top.upper = null;
      changed = true;
    }
    return changed;
  }

  // src/handlers/feed.ts
  function isRecord2(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  var FEED_COMMERCIAL_CARD_GOTO = /^(?:ad_|cm_|banner|game|live|special_s|vip_renew|new_tunnel)/;
  var FEED_COMMERCIAL_GOTO = /^(?:ad_|cm_|banner|special_s|vip)/;
  var FEED_COMMERCIAL_CARD_TYPE = /^(?:cm_|banner_)/;
  var STORY_AD_CARD_GOTO = /* @__PURE__ */ new Set([
    "vertical_ad_av",
    "vertical_ad_live",
    "vertical_ad_picture"
  ]);
  var STORY_OVERLAY_FIELDS = ["story_cart_icon", "free_flow_toast", "game_info", "course_info"];
  function isFeedIndexAdItem(item) {
    if (!isRecord2(item)) return false;
    if (item.ad_info) return true;
    if (item.banner_item) return true;
    if (item.cm_stock) return true;
    if (item.ad_cb) return true;
    if (typeof item.card_goto === "string" && FEED_COMMERCIAL_CARD_GOTO.test(item.card_goto)) {
      return true;
    }
    if (typeof item.goto === "string" && FEED_COMMERCIAL_GOTO.test(item.goto)) {
      return true;
    }
    if (typeof item.card_type === "string" && FEED_COMMERCIAL_CARD_TYPE.test(item.card_type)) {
      return true;
    }
    return false;
  }
  function handleFeedIndexJson(json) {
    if (!isRecord2(json.data) || !Array.isArray(json.data.items)) {
      return false;
    }
    const before = json.data.items.length;
    const filtered = json.data.items.filter((item) => !isFeedIndexAdItem(item));
    json.data.items = filtered;
    return filtered.length !== before;
  }
  function isStoryAdItem(item) {
    if (!isRecord2(item)) return false;
    if (item.ad_info) return true;
    if (item.cm_stock) return true;
    if (item.ad_cb) return true;
    if (typeof item.card_goto === "string" && STORY_AD_CARD_GOTO.has(item.card_goto)) {
      return true;
    }
    return false;
  }
  function handleFeedStoryJson(json) {
    if (!isRecord2(json.data) || !Array.isArray(json.data.items)) {
      return false;
    }
    let changed = false;
    const filtered = [];
    for (const item of json.data.items) {
      if (isStoryAdItem(item)) {
        changed = true;
        continue;
      }
      if (isRecord2(item)) {
        for (const overlayKey of STORY_OVERLAY_FIELDS) {
          if (overlayKey in item) {
            delete item[overlayKey];
            changed = true;
          }
        }
      }
      filtered.push(item);
    }
    if (changed) {
      json.data.items = filtered;
    }
    return changed;
  }

  // src/handlers/splash.ts
  function isRecord3(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  var ONE_YEAR_SECONDS = 31536e3;
  function handleSplashJson(json) {
    if (!isRecord3(json.data)) {
      return false;
    }
    const data = json.data;
    data.max_time = 0;
    data.min_interval = ONE_YEAR_SECONDS;
    data.pull_interval = ONE_YEAR_SECONDS;
    data.show = [];
    data.list = [];
    data.event_list = [];
    if ("keep_ids" in data) {
      data.keep_ids = [];
    }
    return true;
  }

  // src/handlers/teenager.ts
  function isRecord4(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function sanitizeModeStatusEntry(entry) {
    const mode = entry.mode;
    const id = entry.id;
    if (mode !== "teenagers" && id !== 2 && !("teenagers_status" in entry)) {
      return false;
    }
    entry.status = 0;
    entry.is_forced = 0;
    entry.must_teen = 0;
    entry.policy = { interval: 0, use_local_time: false };
    delete entry.popup;
    delete entry.show_popup;
    delete entry.dialog;
    delete entry.toast;
    delete entry.alert;
    return true;
  }
  function handleTeenagerJson(url, json) {
    const data = json.data;
    if (url.includes("/x/v2/account/mode/status")) {
      let changed = false;
      if (Array.isArray(data)) {
        for (const item of data) {
          if (isRecord4(item) && sanitizeModeStatusEntry(item)) {
            changed = true;
          }
        }
        return changed;
      }
      if (isRecord4(data)) {
        if (Array.isArray(data.user_models)) {
          for (const item of data.user_models) {
            if (isRecord4(item) && sanitizeModeStatusEntry(item)) {
              changed = true;
            }
          }
        } else if (sanitizeModeStatusEntry(data)) {
          changed = true;
        }
      }
      return changed;
    }
    if (url.includes("/x/v2/account/teenagers/status")) {
      if (!isRecord4(data)) return false;
      data.teenagers_status = 0;
      data.is_forced = 0;
      data.must_teen = 0;
      data.show_popup = false;
      data.popup = null;
      return true;
    }
    return false;
  }

  // src/entries/bilibili.json.ts
  function main() {
    const config = parseArguments(typeof $argument !== "undefined" ? $argument : void 0);
    const logger = createLogger(config.logLevel, "BiliJson");
    try {
      const url = typeof $request !== "undefined" && typeof $request.url === "string" ? $request.url : "";
      const status = typeof $response !== "undefined" ? $response.status : void 0;
      const rawBody = typeof $response !== "undefined" ? $response.body : void 0;
      if (!url || typeof status === "number" && status !== 200) {
        safeDone({});
        return;
      }
      if (typeof rawBody !== "string" || rawBody.length === 0) {
        safeDone({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        safeDone({});
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        safeDone({});
        return;
      }
      const json = parsed;
      let changed = false;
      if (/\/x\/v2\/account\/(?:mode\/status|teenagers\/status)(?:\?|$)/.test(url)) {
        if (config.removeTeenagerPopup) {
          changed = handleTeenagerJson(url, json);
          if (changed) logger.info("Cleared teenager mode popup (JSON)");
        }
      } else if (/\/x\/v2\/splash\/(?:list|show|brand\/list|event\/list2)(?:\?|$)/.test(url)) {
        if (config.removeSplashAd) {
          changed = handleSplashJson(json);
          if (changed) logger.info("Cleared splash ads (JSON)");
        }
      } else if (/\/x\/v2\/feed\/index\/story(?:\?|$)/.test(url)) {
        if (config.removeFeedAd) {
          changed = handleFeedStoryJson(json);
          if (changed) logger.info("Filtered story feed ads (JSON)");
        }
      } else if (/\/x\/v2\/feed\/index(?:\?|$)/.test(url)) {
        if (config.removeFeedAd) {
          changed = handleFeedIndexJson(json);
          if (changed) logger.info("Filtered home feed index ads (JSON)");
        }
      } else if (/\/x\/v2\/reply(?:\/main)?(?:\?|$)/.test(url)) {
        if (config.removeCommentAd) {
          changed = handleReplyJson(json);
          if (changed) logger.info("Cleaned comment top ads (JSON)");
        }
      }
      if (changed) {
        safeDone({ body: JSON.stringify(json) });
        return;
      }
    } catch (err) {
      logger.error("JSON handler error:", err);
    }
    safeDone({});
  }
  main();
})();
