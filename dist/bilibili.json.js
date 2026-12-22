/*
 * Bilibili Purify & SponsorBlock for Loon
 * License: MIT
 * Built from TypeScript clean-room implementation.
 */
"use strict";
(() => {
  // src/proto/wire.ts
  var globalCodecs = globalThis;
  var cachedEncoder = typeof globalCodecs.TextEncoder === "function" ? new globalCodecs.TextEncoder() : null;
  var cachedDecoder = typeof globalCodecs.TextDecoder === "function" ? new globalCodecs.TextDecoder() : null;

  // src/cdn/optimizer.ts
  var IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
  var UPOS_DOMESTIC_MIRROR_REGEX = /^upos-[a-z0-9-]+-mirror[a-z0-9-]*\.bilivideo\.com$/i;
  var UPOS_OVERSEAS_MIRROR_REGEX = /^(?:upos-[a-z0-9-]+-mirror[a-z0-9-]*ov\.bilivideo\.com|upos-[a-z0-9-]+-mirror[a-z0-9-]*\.akamaized\.net)$/i;
  var UPOS_BILIVIDEO_HOST_REGEX = /^upos-[a-z0-9-]+\.bilivideo\.com$/i;
  var UPOS_AKAMAI_HOST_REGEX = /^upos-[a-z0-9-]+\.akamaized\.net$/i;
  var BCACHE_HOST_REGEX = /^cn-[a-z0-9-]+\.bilivideo\.(?:com|cn)$/i;
  var PCDN_HOST_SUFFIXES = [
    "szbdyd.com",
    "mcdn.bilivideo.cn",
    "mcdn.bilivideo.com",
    "mcdn.bilivideo.net",
    "xycdn.com",
    "nexusedgeio.com",
    "ahdohpiechei.com",
    "mountaintoys.cn",
    "bvmlt.top",
    "yirujs.com"
  ];
  var EXACT_PCDN_HOSTS = /* @__PURE__ */ new Set([
    // Mirror-named node whose TLS cert / edge behavior belongs to PCDN
    "upos-sz-mirror14b.bilivideo.com"
  ]);
  var REDIRECT_TO_P2P_UPOS_HOSTS = /* @__PURE__ */ new Set([
    // Live-verified UPOS mirrors returning HTTP 302 redirects to P2P CDN (yirujs.com)
    "upos-sz-mirrorhw.bilivideo.com",
    "upos-sz-mirrorhwo1.bilivideo.com"
  ]);
  var PCDN_KEYWORD_REGEX = /(?:pcdn|mcdn|302ppio|302kodo)/i;
  var BILIVIDEO_DOMAIN_SUFFIX_REGEX = /\.bilivideo\.[a-z0-9-]+$/i;
  var PCDN_302_SUBDOMAIN_LABEL_REGEX = /^(?:upos-[a-z0-9-]+-)?302[a-z0-9-]*$/i;
  var INCOMPATIBLE_OS_PARAM_REGEX = /(?:^|[?&])os=(?:mcdn|pcdn|bcache|302ppio|302kodo)(?:&|$)/i;
  var BCACHE_OS_PARAM_REGEX = /(?:^|[?&])os=bcache(?:&|$)/i;
  var PCDN_OS_PARAM_REGEX = /(?:^|[?&])os=(?:mcdn|pcdn|302ppio|302kodo)(?:&|$)/i;
  function hostMatchesDomainSuffix(host, suffix) {
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  function isPcdnHost(host) {
    const normalized = host.trim().toLowerCase().replace(/\.+$/, "");
    if (!normalized) return false;
    if (EXACT_PCDN_HOSTS.has(normalized)) return true;
    if (PCDN_KEYWORD_REGEX.test(normalized)) return true;
    for (const suffix of PCDN_HOST_SUFFIXES) {
      if (hostMatchesDomainSuffix(normalized, suffix)) {
        return true;
      }
    }
    if (BILIVIDEO_DOMAIN_SUFFIX_REGEX.test(normalized)) {
      const firstLabel = normalized.split(".", 1)[0] ?? "";
      if (PCDN_302_SUBDOMAIN_LABEL_REGEX.test(firstLabel)) {
        return true;
      }
    }
    return false;
  }
  function isRedirectToP2pUposHost(host) {
    const normalized = host.trim().toLowerCase().replace(/\.+$/, "");
    return REDIRECT_TO_P2P_UPOS_HOSTS.has(normalized);
  }
  var TIER_WEIGHT = {
    mirror_domestic: 0,
    mirror_overseas: 1,
    upos_other: 2,
    bcache: 3,
    other: 4,
    pcdn: 5
  };
  function parseStreamUrl(rawUrl) {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    const match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?/i.exec(trimmed);
    if (!match) return null;
    const scheme = match[1].toLowerCase();
    let authority = match[2];
    if (authority.includes("@")) return null;
    let host = authority;
    let port = "";
    if (authority.startsWith("[")) {
      const closeIdx = authority.indexOf("]");
      if (closeIdx === -1) return null;
      host = authority.slice(0, closeIdx + 1).toLowerCase();
      port = authority.slice(closeIdx + 1);
    } else {
      const colonIdx = authority.indexOf(":");
      if (colonIdx !== -1) {
        host = authority.slice(0, colonIdx).toLowerCase();
        port = authority.slice(colonIdx);
      } else {
        host = authority.toLowerCase();
      }
    }
    host = host.replace(/\.+$/, "");
    if (!host) return null;
    return {
      scheme,
      host,
      port,
      pathname: match[3] ?? "/",
      search: match[4] ?? ""
    };
  }
  function classifyCdnHost(host, search = "") {
    const normalized = host.trim().toLowerCase().replace(/\.+$/, "");
    if (!normalized) return "other";
    if (IPV4_REGEX.test(normalized) || normalized.startsWith("[")) {
      return "pcdn";
    }
    if (isPcdnHost(normalized) || isRedirectToP2pUposHost(normalized) || PCDN_OS_PARAM_REGEX.test(search)) {
      return "pcdn";
    }
    if (UPOS_OVERSEAS_MIRROR_REGEX.test(normalized)) {
      return "mirror_overseas";
    }
    if (UPOS_DOMESTIC_MIRROR_REGEX.test(normalized)) {
      return "mirror_domestic";
    }
    if (UPOS_BILIVIDEO_HOST_REGEX.test(normalized) || UPOS_AKAMAI_HOST_REGEX.test(normalized)) {
      return "upos_other";
    }
    if (BCACHE_HOST_REGEX.test(normalized) || BCACHE_OS_PARAM_REGEX.test(search)) {
      return "bcache";
    }
    return "other";
  }
  function classifyStreamUrl(rawUrl) {
    const parsed = parseStreamUrl(rawUrl);
    if (!parsed) return "other";
    return classifyCdnHost(parsed.host, parsed.search);
  }
  function isHostSwappableUposUrl(rawUrl) {
    const parsed = parseStreamUrl(rawUrl);
    if (!parsed) return false;
    if (parsed.port !== "") return false;
    if (!UPOS_BILIVIDEO_HOST_REGEX.test(parsed.host)) return false;
    if (isPcdnHost(parsed.host)) return false;
    if (!parsed.pathname.startsWith("/upgcxcode/")) return false;
    if (INCOMPATIBLE_OS_PARAM_REGEX.test(parsed.search)) return false;
    return true;
  }
  function isValidTargetUposHost(host) {
    const cleaned = host.trim().toLowerCase().replace(/\.+$/, "");
    if (!cleaned) return false;
    if (isPcdnHost(cleaned) || isRedirectToP2pUposHost(cleaned)) return false;
    if (hostMatchesDomainSuffix(cleaned, "akamaized.net")) return false;
    return UPOS_BILIVIDEO_HOST_REGEX.test(cleaned);
  }
  function swapUposHost(rawUrl, targetHost) {
    if (!isHostSwappableUposUrl(rawUrl)) return null;
    const cleanedHost = targetHost.trim().toLowerCase().replace(/\.+$/, "");
    if (!isValidTargetUposHost(cleanedHost)) return null;
    const parsed = parseStreamUrl(rawUrl);
    if (!parsed) return null;
    return `https://${cleanedHost}${parsed.pathname}${parsed.search}`;
  }
  function optimizeUrlList(baseUrl, backupUrls, options = {}) {
    const allowHostSwap = options.allowHostSwap !== false;
    const rawInputs = [];
    if (typeof baseUrl === "string" && baseUrl.trim().length > 0) {
      rawInputs.push(baseUrl.trim());
    }
    for (const u of backupUrls) {
      if (typeof u === "string" && u.trim().length > 0) {
        rawInputs.push(u.trim());
      }
    }
    if (rawInputs.length === 0) {
      return { baseUrl, backupUrls: [...backupUrls], changed: false };
    }
    const dedupedOriginals = [];
    const seenOrig = /* @__PURE__ */ new Set();
    for (const u of rawInputs) {
      if (!seenOrig.has(u)) {
        seenOrig.add(u);
        dedupedOriginals.push(u);
      }
    }
    const preferredList = [];
    const preferredRank = /* @__PURE__ */ new Map();
    for (const rawHost of options.preferredHosts ?? []) {
      const cleaned = rawHost.trim().toLowerCase().replace(/\.+$/, "");
      if (isValidTargetUposHost(cleaned) && !preferredRank.has(cleaned)) {
        preferredRank.set(cleaned, preferredList.length);
        preferredList.push(cleaned);
      }
    }
    let swappableTemplate = null;
    for (const u of dedupedOriginals) {
      if (isHostSwappableUposUrl(u)) {
        if (!swappableTemplate || classifyStreamUrl(u) === "mirror_domestic") {
          swappableTemplate = u;
          if (classifyStreamUrl(u) === "mirror_domestic") break;
        }
      }
    }
    const indexedOriginals = dedupedOriginals.map((url, idx) => {
      const parsed = parseStreamUrl(url);
      const host = parsed?.host ?? "";
      const tier = parsed ? classifyCdnHost(parsed.host, parsed.search) : "other";
      const prefIdx = preferredRank.has(host) ? preferredRank.get(host) : Number.MAX_SAFE_INTEGER;
      return { url, idx, host, tier, prefIdx };
    });
    indexedOriginals.sort((a, b) => {
      if (a.prefIdx !== b.prefIdx) return a.prefIdx - b.prefIdx;
      const tw = TIER_WEIGHT[a.tier] - TIER_WEIGHT[b.tier];
      if (tw !== 0) return tw;
      return a.idx - b.idx;
    });
    const finalUrls = [];
    const finalSeen = /* @__PURE__ */ new Set();
    const addUrl = (u) => {
      if (!finalSeen.has(u)) {
        finalSeen.add(u);
        finalUrls.push(u);
      }
    };
    if (allowHostSwap && swappableTemplate && preferredList.length > 0) {
      const bestHost = preferredList[0];
      const existingBest = indexedOriginals.find(
        (item) => item.host === bestHost && isHostSwappableUposUrl(item.url)
      );
      if (existingBest) {
        addUrl(existingBest.url);
      } else {
        const swapped = swapUposHost(swappableTemplate, bestHost);
        if (swapped) {
          addUrl(swapped);
        }
      }
      if (preferredList.length > 1) {
        const secondHost = preferredList[1];
        const existingSecond = indexedOriginals.find(
          (item) => item.host === secondHost && isHostSwappableUposUrl(item.url)
        );
        if (existingSecond) {
          addUrl(existingSecond.url);
        } else {
          const swappedSecond = swapUposHost(swappableTemplate, secondHost);
          if (swappedSecond) {
            addUrl(swappedSecond);
          }
        }
      }
    }
    for (const item of indexedOriginals) {
      addUrl(item.url);
    }
    const nextBaseUrl = finalUrls[0];
    const nextBackupUrls = finalUrls.slice(1);
    const origChanged = nextBaseUrl !== baseUrl || nextBackupUrls.length !== backupUrls.length || nextBackupUrls.some((u, i) => u !== backupUrls[i]);
    return {
      baseUrl: nextBaseUrl,
      backupUrls: nextBackupUrls,
      changed: origChanged
    };
  }
  function arrayMatchesStrings(raw, expected) {
    if (!Array.isArray(raw) || raw.length !== expected.length) return false;
    for (let i = 0; i < expected.length; i += 1) {
      if (raw[i] !== expected[i]) return false;
    }
    return true;
  }
  function isWritablePrimaryKey(item, key) {
    if (!Object.prototype.hasOwnProperty.call(item, key)) return false;
    const val = item[key];
    return typeof val === "string" || val === null;
  }
  function optimizeJsonMediaItem(item, options) {
    const writableCamelBase = isWritablePrimaryKey(item, "baseUrl");
    const writableSnakeBase = isWritablePrimaryKey(item, "base_url");
    const writableUrl = isWritablePrimaryKey(item, "url");
    const hasWritablePrimaryKey = writableCamelBase || writableSnakeBase || writableUrl;
    const rawPrimaryUrls = [];
    if (typeof item.baseUrl === "string" && item.baseUrl.trim().length > 0) {
      rawPrimaryUrls.push(item.baseUrl.trim());
    }
    if (typeof item.base_url === "string" && item.base_url.trim().length > 0) {
      rawPrimaryUrls.push(item.base_url.trim());
    }
    if (typeof item.url === "string" && item.url.trim().length > 0) {
      rawPrimaryUrls.push(item.url.trim());
    }
    const camelBackups = Array.isArray(item.backupUrl) ? item.backupUrl.filter((u) => typeof u === "string" && u.trim().length > 0) : null;
    const snakeBackups = Array.isArray(item.backup_url) ? item.backup_url.filter((u) => typeof u === "string" && u.trim().length > 0) : null;
    const primaryBaseUrl = rawPrimaryUrls[0] ?? "";
    const mergedBackups = [];
    const seenBackups = /* @__PURE__ */ new Set();
    const pushBackup = (u) => {
      const trimmed = u.trim();
      if (trimmed && !seenBackups.has(trimmed)) {
        seenBackups.add(trimmed);
        mergedBackups.push(trimmed);
      }
    };
    for (let i = 1; i < rawPrimaryUrls.length; i += 1) {
      pushBackup(rawPrimaryUrls[i]);
    }
    if (camelBackups !== null) {
      for (const u of camelBackups) pushBackup(u);
    }
    if (snakeBackups !== null) {
      for (const u of snakeBackups) pushBackup(u);
    }
    if (!primaryBaseUrl && mergedBackups.length === 0) {
      return false;
    }
    const res = optimizeUrlList(primaryBaseUrl, mergedBackups, options);
    const targetBackups = hasWritablePrimaryKey ? res.backupUrls : [res.baseUrl, ...res.backupUrls];
    const needsBaseWrite = hasWritablePrimaryKey && (writableCamelBase && item.baseUrl !== res.baseUrl || writableSnakeBase && item.base_url !== res.baseUrl || writableUrl && item.url !== res.baseUrl);
    const needsBackupWrite = camelBackups !== null && !arrayMatchesStrings(item.backupUrl, targetBackups) || snakeBackups !== null && !arrayMatchesStrings(item.backup_url, targetBackups) || camelBackups === null && snakeBackups === null && targetBackups.length > 0;
    if (!needsBaseWrite && !needsBackupWrite) {
      return false;
    }
    if (writableCamelBase) item.baseUrl = res.baseUrl;
    if (writableSnakeBase) item.base_url = res.baseUrl;
    if (writableUrl) item.url = res.baseUrl;
    if (camelBackups !== null) item.backupUrl = [...targetBackups];
    if (snakeBackups !== null) item.backup_url = [...targetBackups];
    if (camelBackups === null && snakeBackups === null && targetBackups.length > 0) {
      if (Object.prototype.hasOwnProperty.call(item, "backupUrl") && item.backupUrl === null) {
        item.backupUrl = [...targetBackups];
      } else if (Object.prototype.hasOwnProperty.call(item, "backup_url") && item.backup_url === null) {
        item.backup_url = [...targetBackups];
      } else if (writableCamelBase) {
        item.backupUrl = [...targetBackups];
      } else {
        item.backup_url = [...targetBackups];
      }
    }
    return true;
  }
  function collectJsonMediaContainers(json) {
    const containers = [];
    const data = json.data;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      containers.push(data);
    }
    const result = json.result;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const resObj = result;
      containers.push(resObj);
      const vi = resObj.video_info;
      if (vi && typeof vi === "object" && !Array.isArray(vi)) {
        containers.push(vi);
      }
    }
    return containers;
  }
  function collectJsonStreamItems(json) {
    const items = [];
    for (const container of collectJsonMediaContainers(json)) {
      const dash = container.dash;
      if (dash && typeof dash === "object" && !Array.isArray(dash)) {
        const dashObj = dash;
        for (const key of ["video", "audio"]) {
          const arr = dashObj[key];
          if (Array.isArray(arr)) {
            for (const el of arr) {
              if (el && typeof el === "object" && !Array.isArray(el)) {
                items.push(el);
              }
            }
          }
        }
        const dolby = dashObj.dolby;
        if (dolby && typeof dolby === "object" && !Array.isArray(dolby)) {
          const dolbyAudio = dolby.audio;
          if (Array.isArray(dolbyAudio)) {
            for (const el of dolbyAudio) {
              if (el && typeof el === "object" && !Array.isArray(el)) {
                items.push(el);
              }
            }
          }
        }
        const flac = dashObj.flac;
        if (flac && typeof flac === "object" && !Array.isArray(flac)) {
          const flacAudio = flac.audio;
          if (flacAudio && typeof flacAudio === "object" && !Array.isArray(flacAudio)) {
            items.push(flacAudio);
          }
        }
      }
      const durl = container.durl;
      if (Array.isArray(durl)) {
        for (const el of durl) {
          if (el && typeof el === "object" && !Array.isArray(el)) {
            items.push(el);
          }
        }
      }
    }
    return items;
  }
  function findSampleUposUrlFromJson(json) {
    for (const item of collectJsonStreamItems(json)) {
      for (const key of ["baseUrl", "base_url", "url"]) {
        const v = item[key];
        if (typeof v === "string" && isHostSwappableUposUrl(v)) {
          return v;
        }
      }
      for (const key of ["backupUrl", "backup_url"]) {
        const arr = item[key];
        if (Array.isArray(arr)) {
          for (const u of arr) {
            if (typeof u === "string" && isHostSwappableUposUrl(u)) {
              return u;
            }
          }
        }
      }
    }
    return null;
  }
  function optimizePlayUrlJson(json, options = {}) {
    let changed = false;
    for (const item of collectJsonStreamItems(json)) {
      if (optimizeJsonMediaItem(item, options)) {
        changed = true;
      }
    }
    return changed;
  }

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
    enableCdnOptimize: true,
    cdnPreference: "auto",
    cdnCacheTtlMinutes: 30,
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
    "enableCdnOptimize",
    "cdnPreference",
    "cdnCacheTtl",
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
  function parseCdnPreference(value, fallback) {
    const s = parseString(value, fallback).toLowerCase();
    if (s === "auto" || s === "ali" || s === "cos" || s === "hw" || s === "bos" || s === "aliov" || s === "cosov") {
      return s;
    }
    return fallback;
  }
  function parseCdnCacheTtlMinutes(value, fallback) {
    if (typeof value === "number" && Number.isFinite(value)) {
      const rounded = Math.floor(value);
      if (rounded >= 1 && rounded <= 1440) return rounded;
      return fallback;
    }
    if (typeof value === "string") {
      const cleaned = stripQuotes(value);
      if (!cleaned || isTemplatePlaceholder(cleaned)) return fallback;
      const parsed = Number(cleaned);
      if (Number.isFinite(parsed)) {
        const rounded = Math.floor(parsed);
        if (rounded >= 1 && rounded <= 1440) return rounded;
      }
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
      enableCdnOptimize: parseBool(map.enableCdnOptimize, DEFAULT_CONFIG.enableCdnOptimize),
      cdnPreference: parseCdnPreference(map.cdnPreference, DEFAULT_CONFIG.cdnPreference),
      cdnCacheTtlMinutes: parseCdnCacheTtlMinutes(map.cdnCacheTtl, DEFAULT_CONFIG.cdnCacheTtlMinutes),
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
  function isLoonRuntime() {
    return typeof $loon !== "undefined";
  }
  function getHttpTimeoutValue(timeoutMs = 3e3) {
    return isLoonRuntime() ? timeoutMs : Math.max(1, Math.ceil(timeoutMs / 1e3));
  }
  function normalizeHttpStatus(rawStatus, rawStatusCode) {
    for (const candidate of [rawStatus, rawStatusCode]) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && Number.isInteger(candidate) && candidate >= 0) {
        return candidate;
      }
      if (typeof candidate === "string") {
        const trimmed = candidate.trim();
        if (/^\d+$/.test(trimmed)) {
          const parsed = Number(trimmed);
          if (Number.isFinite(parsed) && Number.isInteger(parsed)) {
            return parsed;
          }
        }
      }
    }
    return 0;
  }
  function httpGet(url, headers = {}, timeoutMs = 3e3, extraOptions) {
    return new Promise((resolve) => {
      if (typeof $httpClient === "undefined" || typeof $httpClient.get !== "function") {
        resolve({ status: 0, headers: {}, body: "", error: "$httpClient is unavailable" });
        return;
      }
      const opts = {
        url,
        headers,
        timeout: getHttpTimeoutValue(timeoutMs)
      };
      if (extraOptions?.autoRedirect !== void 0) {
        opts["auto-redirect"] = extraOptions.autoRedirect;
      }
      const timers = globalThis;
      let settled = false;
      let timer;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0 && typeof timers.clearTimeout === "function") {
          try {
            timers.clearTimeout(timer);
          } catch {
          }
        }
        resolve(result);
      };
      if (typeof timers.setTimeout === "function" && timeoutMs > 0) {
        try {
          timer = timers.setTimeout(() => {
            finish({
              status: 0,
              headers: {},
              body: "",
              error: `HTTP request timed out after ${timeoutMs}ms`
            });
          }, timeoutMs + 50);
        } catch {
          timer = void 0;
        }
      }
      try {
        $httpClient.get(opts, (error, response, data) => {
          const normalizedStatus = normalizeHttpStatus(response?.status, response?.statusCode);
          if (error) {
            finish({
              status: normalizedStatus,
              headers: response?.headers ?? {},
              body: typeof data === "string" ? data : "",
              error: error instanceof Error ? error.message : String(error)
            });
            return;
          }
          finish({
            status: normalizedStatus,
            headers: response?.headers ?? {},
            body: typeof data === "string" ? data : ""
          });
        });
      } catch (err) {
        finish({
          status: 0,
          headers: {},
          body: "",
          error: err instanceof Error ? err.message : String(err)
        });
      }
    });
  }
  function storeRead(key) {
    try {
      if (typeof $persistentStore === "undefined" || typeof $persistentStore.read !== "function") {
        return null;
      }
      const val = $persistentStore.read(key);
      return typeof val === "string" ? val : null;
    } catch {
      return null;
    }
  }
  function storeWrite(key, value) {
    try {
      if (typeof $persistentStore === "undefined" || typeof $persistentStore.write !== "function") {
        return false;
      }
      return Boolean($persistentStore.write(value, key));
    } catch {
      return false;
    }
  }
  function storeDelete(key) {
    try {
      if (typeof $persistentStore === "undefined" || typeof $persistentStore.write !== "function") {
        return false;
      }
      return Boolean($persistentStore.write(null, key));
    } catch {
      return false;
    }
  }
  function safeDone(result) {
    if (typeof $done === "function") {
      $done(result ?? {});
    }
  }

  // src/cdn/probe.ts
  var CDN_CACHE_STORE_KEY = "bili:cdn:best:v1";
  var CDN_PROBE_TIMEOUT_MS = 1200;
  var CDN_FAIL_COOLDOWN_MS = 2 * 60 * 1e3;
  var MAX_RANKED_HOSTS = 4;
  var DEFAULT_AUTO_CDN_CANDIDATES = [
    "upos-sz-mirrorali.bilivideo.com",
    "upos-sz-mirroralib.bilivideo.com",
    "upos-sz-mirrorcos.bilivideo.com",
    "upos-sz-mirrorcosb.bilivideo.com",
    "upos-sz-mirrorhwb.bilivideo.com",
    "upos-sz-mirror08c.bilivideo.com",
    "upos-sz-mirror08h.bilivideo.com",
    "upos-sz-mirrorbos.bilivideo.com"
  ];
  var CDN_PREFERENCE_HOSTS = {
    ali: ["upos-sz-mirrorali.bilivideo.com", "upos-sz-mirroralib.bilivideo.com"],
    cos: [
      "upos-sz-mirrorcos.bilivideo.com",
      "upos-sz-mirrorcosb.bilivideo.com",
      "upos-sz-mirrorcoso1.bilivideo.com"
    ],
    hw: [
      "upos-sz-mirrorhwb.bilivideo.com",
      "upos-sz-mirror08c.bilivideo.com",
      "upos-sz-mirror08h.bilivideo.com"
    ],
    bos: ["upos-sz-mirrorbos.bilivideo.com", "upos-sz-mirrorbd.bilivideo.com"],
    aliov: ["upos-sz-mirroraliov.bilivideo.com", "upos-sz-mirrorali.bilivideo.com"],
    cosov: ["upos-sz-mirrorcosov.bilivideo.com", "upos-sz-mirrorcos.bilivideo.com"]
  };
  function readCdnCache(ttlMs, now = Date.now()) {
    const raw = storeRead(CDN_CACHE_STORE_KEY);
    if (!raw) {
      return { hit: false, inCooldown: false, record: null };
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        storeDelete(CDN_CACHE_STORE_KEY);
        return { hit: false, inCooldown: false, record: null };
      }
      const rec = parsed;
      if (typeof rec.cooldownUntil === "number" && Number.isFinite(rec.cooldownUntil) && rec.cooldownUntil > now && rec.cooldownUntil - now <= CDN_FAIL_COOLDOWN_MS + 5e3) {
        return {
          hit: false,
          inCooldown: true,
          record: {
            bestHost: "",
            rankedHosts: [],
            latencies: {},
            ts: typeof rec.ts === "number" ? rec.ts : now,
            cooldownUntil: rec.cooldownUntil
          }
        };
      }
      if (typeof rec.bestHost === "string" && isValidTargetUposHost(rec.bestHost) && Array.isArray(rec.rankedHosts) && typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts <= now + 5e3 && now - rec.ts < ttlMs) {
        const rankedHosts = rec.rankedHosts.filter(
          (h) => typeof h === "string" && isValidTargetUposHost(h)
        );
        if (rankedHosts.length > 0) {
          const latencies = {};
          if (rec.latencies && typeof rec.latencies === "object" && !Array.isArray(rec.latencies)) {
            for (const [k, v] of Object.entries(rec.latencies)) {
              if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
                latencies[k] = v;
              }
            }
          }
          return {
            hit: true,
            inCooldown: false,
            record: {
              bestHost: rankedHosts[0],
              rankedHosts,
              latencies,
              ts: rec.ts
            }
          };
        }
      }
    } catch {
      storeDelete(CDN_CACHE_STORE_KEY);
    }
    return { hit: false, inCooldown: false, record: null };
  }
  function writeCdnCache(record) {
    return storeWrite(CDN_CACHE_STORE_KEY, JSON.stringify(record));
  }
  function writeCdnFailureCooldown(now) {
    writeCdnCache({
      bestHost: "",
      rankedHosts: [],
      latencies: {},
      ts: now,
      cooldownUntil: now + CDN_FAIL_COOLDOWN_MS
    });
  }
  function hasRedirectLocationHeader(headers) {
    if (!headers) return false;
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "location" && typeof v === "string" && v.trim().length > 0) {
        return true;
      }
    }
    return false;
  }
  function isReachableRootProbeStatus(status) {
    return status >= 200 && status < 300 || status >= 400 && status < 500 || status === 959;
  }
  function isPlayableRangeProbeStatus(status) {
    return status === 200 || status === 206;
  }
  async function probeSingleHost(host, sampleUposUrl, timeoutMs) {
    const swappedUrl = sampleUposUrl ? swapUposHost(sampleUposUrl, host) : null;
    const probeUrl = swappedUrl ?? `https://${host}/`;
    const headers = swappedUrl ? {
      Referer: "https://www.bilibili.com",
      Range: "bytes=0-0"
    } : {
      Referer: "https://www.bilibili.com"
    };
    const startedAt = Date.now();
    const res = await httpGet(probeUrl, headers, timeoutMs, { autoRedirect: false });
    if (res.error) {
      return null;
    }
    const status = Number.isInteger(res.status) ? res.status : 0;
    if (status >= 300 && status < 400 || hasRedirectLocationHeader(res.headers)) {
      return null;
    }
    const ok = swappedUrl ? isPlayableRangeProbeStatus(status) : isReachableRootProbeStatus(status);
    if (!ok) {
      return null;
    }
    const latencyMs = Math.max(1, Date.now() - startedAt);
    return { host, latencyMs };
  }
  async function resolvePreferredCdnHosts(config, logger, options = {}) {
    if (!config.enableCdnOptimize) {
      return [];
    }
    if (config.cdnPreference !== "auto") {
      const manual = CDN_PREFERENCE_HOSTS[config.cdnPreference];
      return manual ? [...manual] : [];
    }
    const now = options.now ?? Date.now();
    const ttlMs = Math.max(6e4, config.cdnCacheTtlMinutes * 60 * 1e3);
    const cached = readCdnCache(ttlMs, now);
    if (cached.hit && cached.record) {
      logger.debug(
        `CDN cache hit: best=${cached.record.bestHost} (${cached.record.latencies[cached.record.bestHost] ?? "?"}ms)`
      );
      return [...cached.record.rankedHosts];
    }
    if (cached.inCooldown) {
      logger.debug("CDN auto-probe in failure cooldown; using static tier ordering");
      return [];
    }
    const sampleUrl = options.sampleUposUrl && isHostSwappableUposUrl(options.sampleUposUrl) ? options.sampleUposUrl : null;
    const rawCandidates = options.candidates ?? DEFAULT_AUTO_CDN_CANDIDATES;
    const candidates = [];
    const seen = /* @__PURE__ */ new Set();
    for (const h of rawCandidates) {
      const cleaned = h.trim().toLowerCase().replace(/\.+$/, "");
      if (isValidTargetUposHost(cleaned) && !seen.has(cleaned)) {
        seen.add(cleaned);
        candidates.push(cleaned);
      }
    }
    if (candidates.length === 0) {
      return [];
    }
    const timeoutMs = options.timeoutMs ?? CDN_PROBE_TIMEOUT_MS;
    const probeResults = await Promise.all(
      candidates.map((host) => probeSingleHost(host, sampleUrl, timeoutMs))
    );
    const reachable = probeResults.filter(
      (item) => item !== null
    );
    if (reachable.length === 0) {
      logger.warn("CDN auto-probe found no reachable mirror nodes; entering 2m cooldown");
      writeCdnFailureCooldown(now);
      return [];
    }
    reachable.sort((a, b) => a.latencyMs - b.latencyMs);
    const top = reachable.slice(0, MAX_RANKED_HOSTS);
    const rankedHosts = top.map((r) => r.host);
    const latencies = {};
    for (const r of top) {
      latencies[r.host] = r.latencyMs;
    }
    const record = {
      bestHost: rankedHosts[0],
      rankedHosts,
      latencies,
      ts: now
    };
    writeCdnCache(record);
    logger.info(
      `CDN auto-selected ${record.bestHost} (${latencies[record.bestHost]}ms; ${reachable.length}/${candidates.length} reachable)`
    );
    return rankedHosts;
  }

  // src/handlers/comment.ts
  var COMMERCIAL_URL_PATTERN = /(?:(?:^|[^a-z0-9.-])b23\.tv\/(?:cm|mall)(?:$|[^a-z0-9_])|(?:^|[^a-z0-9-])(?:(?:cm|gaoneng|mall)\.bilibili\.com|uland\.taobao\.com|u\.jd\.com|pinduoduo\.com)(?:$|[^a-z0-9.-])|ad_cb=)/i;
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
  var PGC_PROMO_MODULE_TYPES = /* @__PURE__ */ new Set(["TIP", "TIP_V2"]);
  var PGC_PROMO_BANNER_URL_PATTERN = /^https?:\/\/www\.bilibili\.com\/blackboard\/era\//i;
  function handlePgcChannelJson(json) {
    if (!isRecord2(json.data) || !Array.isArray(json.data.modules)) {
      return false;
    }
    let changed = false;
    const keptModules = [];
    for (const mod of json.data.modules) {
      if (isRecord2(mod)) {
        const modType = typeof mod.type === "string" ? mod.type : "";
        if (PGC_PROMO_MODULE_TYPES.has(modType)) {
          changed = true;
          continue;
        }
        if (modType === "BANNER" && isRecord2(mod.module_data) && Array.isArray(mod.module_data.items)) {
          const beforeItems = mod.module_data.items.length;
          const filteredItems = mod.module_data.items.filter((item) => {
            if (!isRecord2(item) || typeof item.url !== "string") return true;
            return !PGC_PROMO_BANNER_URL_PATTERN.test(item.url.trim());
          });
          if (filteredItems.length !== beforeItems) {
            mod.module_data.items = filteredItems;
            changed = true;
            if (filteredItems.length === 0) {
              continue;
            }
          }
        }
      }
      keptModules.push(mod);
    }
    if (changed) {
      json.data.modules = keptModules;
    }
    return changed;
  }
  function handlePgcActivityMaterialJson(json) {
    if (!isRecord2(json.data)) {
      return false;
    }
    const data = json.data;
    const alreadyClean = data.closeType === "close_win" && Array.isArray(data.container) && data.container.length === 0 && data.showTime === "";
    if (alreadyClean) {
      return false;
    }
    data.closeType = "close_win";
    data.container = [];
    data.showTime = "";
    return true;
  }
  function handleCommercialMaterialEmptyJson(json) {
    if (json.code === -404 && json.data === null) {
      return false;
    }
    json.code = -404;
    json.message = "-404";
    json.data = null;
    return true;
  }

  // src/handlers/player.ts
  var PGC_PAYMENT_PROMO_KEYS = [
    "vip_promotion",
    "vip_first_promotion",
    "vip_discount_promotion",
    "promotion",
    "coupon_promotion"
  ];
  function handlePgcSeasonJson(json) {
    const data = json.data;
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return false;
    }
    const payment = data.payment;
    if (typeof payment !== "object" || payment === null || Array.isArray(payment)) {
      return false;
    }
    const paymentRec = payment;
    let changed = false;
    for (const key of PGC_PAYMENT_PROMO_KEYS) {
      if (key in paymentRec && paymentRec[key] !== void 0) {
        delete paymentRec[key];
        changed = true;
      }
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
  async function main() {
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
      } else if (/\/(?:pgc\/page\/channel|ogv\/page\/v2\/(?:bangumi|cinema))(?:\?|$)/.test(url)) {
        if (config.removeFeedAd) {
          changed = handlePgcChannelJson(json);
          if (changed) logger.info("Cleaned PGC/OGV channel tip & promo banners (JSON)");
        }
      } else if (/\/pgc\/activity\/deliver\/material\/receive(?:\?|$)/.test(url)) {
        if (config.removeFeedAd) {
          changed = handlePgcActivityMaterialJson(json);
          if (changed) logger.info("Suppressed PGC activity popup material (JSON)");
        }
      } else if (/\/x\/(?:vip\/ads\/materials|resource\/top\/activity)(?:\?|$)/.test(url)) {
        if (config.removeFeedAd) {
          changed = handleCommercialMaterialEmptyJson(json);
          if (changed) logger.info("Cleared VIP/top activity ad materials (JSON)");
        }
      } else if (/\/pgc\/view\/v2\/app\/season(?:\?|$)/.test(url)) {
        if (config.removePauseAd) {
          changed = handlePgcSeasonJson(json);
          if (changed) logger.info("Removed PGC season payment promo banner (JSON)");
        }
      } else if (/\/x\/v2\/reply(?:\/main)?(?:\?|$)/.test(url)) {
        if (config.removeCommentAd) {
          changed = handleReplyJson(json);
          if (changed) logger.info("Cleaned comment top ads (JSON)");
        }
      } else if (/\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/(?:web|api)\/playurl)(?:\?|$)/.test(url)) {
        if (config.enableCdnOptimize) {
          const sampleUrl = findSampleUposUrlFromJson(json);
          const preferredHosts = await resolvePreferredCdnHosts(config, logger, {
            sampleUposUrl: sampleUrl
          });
          changed = optimizePlayUrlJson(json, { preferredHosts });
          if (changed) {
            logger.info(
              `Optimized JSON playurl CDN streams${preferredHosts[0] ? ` (preferred=${preferredHosts[0]})` : ""}`
            );
          }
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
  main().catch((err) => {
    try {
      console.log(`[BiliJson][ERROR] Unhandled failure: ${String(err)}`);
    } catch {
    }
    safeDone({});
  });
})();
