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
      } catch (err2) {
        finish({
          status: 0,
          headers: {},
          body: "",
          error: err2 instanceof Error ? err2.message : String(err2)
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

  // node_modules/fflate/esm/browser.js
  var u8 = Uint8Array;
  var u16 = Uint16Array;
  var i32 = Int32Array;
  var fleb = new u8([
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    2,
    2,
    2,
    2,
    3,
    3,
    3,
    3,
    4,
    4,
    4,
    4,
    5,
    5,
    5,
    5,
    0,
    /* unused */
    0,
    0,
    /* impossible */
    0
  ]);
  var fdeb = new u8([
    0,
    0,
    0,
    0,
    1,
    1,
    2,
    2,
    3,
    3,
    4,
    4,
    5,
    5,
    6,
    6,
    7,
    7,
    8,
    8,
    9,
    9,
    10,
    10,
    11,
    11,
    12,
    12,
    13,
    13,
    /* unused */
    0,
    0
  ]);
  var clim = new u8([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
  var freb = function(eb, start) {
    var b = new u16(31);
    for (var i = 0; i < 31; ++i) {
      b[i] = start += 1 << eb[i - 1];
    }
    var r = new i32(b[30]);
    for (var i = 1; i < 30; ++i) {
      for (var j = b[i]; j < b[i + 1]; ++j) {
        r[j] = j - b[i] << 5 | i;
      }
    }
    return { b, r };
  };
  var _a = freb(fleb, 2);
  var fl = _a.b;
  var revfl = _a.r;
  fl[28] = 258, revfl[258] = 28;
  var _b = freb(fdeb, 0);
  var fd = _b.b;
  var revfd = _b.r;
  var rev = new u16(32768);
  for (i = 0; i < 32768; ++i) {
    x = (i & 43690) >> 1 | (i & 21845) << 1;
    x = (x & 52428) >> 2 | (x & 13107) << 2;
    x = (x & 61680) >> 4 | (x & 3855) << 4;
    rev[i] = ((x & 65280) >> 8 | (x & 255) << 8) >> 1;
  }
  var x;
  var i;
  var hMap = (function(cd, mb, r) {
    var s = cd.length;
    var i = 0;
    var l = new u16(mb);
    for (; i < s; ++i) {
      if (cd[i])
        ++l[cd[i] - 1];
    }
    var le = new u16(mb);
    for (i = 1; i < mb; ++i) {
      le[i] = le[i - 1] + l[i - 1] << 1;
    }
    var co;
    if (r) {
      co = new u16(1 << mb);
      var rvb = 15 - mb;
      for (i = 0; i < s; ++i) {
        if (cd[i]) {
          var sv = i << 4 | cd[i];
          var r_1 = mb - cd[i];
          var v = le[cd[i] - 1]++ << r_1;
          for (var m = v | (1 << r_1) - 1; v <= m; ++v) {
            co[rev[v] >> rvb] = sv;
          }
        }
      }
    } else {
      co = new u16(s);
      for (i = 0; i < s; ++i) {
        if (cd[i]) {
          co[i] = rev[le[cd[i] - 1]++] >> 15 - cd[i];
        }
      }
    }
    return co;
  });
  var flt = new u8(288);
  for (i = 0; i < 144; ++i)
    flt[i] = 8;
  var i;
  for (i = 144; i < 256; ++i)
    flt[i] = 9;
  var i;
  for (i = 256; i < 280; ++i)
    flt[i] = 7;
  var i;
  for (i = 280; i < 288; ++i)
    flt[i] = 8;
  var i;
  var fdt = new u8(32);
  for (i = 0; i < 32; ++i)
    fdt[i] = 5;
  var i;
  var flrm = /* @__PURE__ */ hMap(flt, 9, 1);
  var fdrm = /* @__PURE__ */ hMap(fdt, 5, 1);
  var max = function(a) {
    var m = a[0];
    for (var i = 1; i < a.length; ++i) {
      if (a[i] > m)
        m = a[i];
    }
    return m;
  };
  var bits = function(d, p, m) {
    var o = p / 8 | 0;
    return (d[o] | d[o + 1] << 8) >> (p & 7) & m;
  };
  var bits16 = function(d, p) {
    var o = p / 8 | 0;
    return (d[o] | d[o + 1] << 8 | d[o + 2] << 16) >> (p & 7);
  };
  var shft = function(p) {
    return (p + 7) / 8 | 0;
  };
  var slc = function(v, s, e) {
    if (s == null || s < 0)
      s = 0;
    if (e == null || e > v.length)
      e = v.length;
    return new u8(v.subarray(s, e));
  };
  var ec = [
    "unexpected EOF",
    "invalid block type",
    "invalid length/literal",
    "invalid distance",
    "stream finished",
    "no stream handler",
    ,
    // determined by compression function
    "no callback",
    "invalid UTF-8 data",
    "extra field too long",
    "date not in range 1980-2099",
    "filename too long",
    "stream finishing",
    "invalid zip data"
    // determined by unknown compression method
  ];
  var err = function(ind, msg, nt) {
    var e = new Error(msg || ec[ind]);
    e.code = ind;
    if (Error.captureStackTrace)
      Error.captureStackTrace(e, err);
    if (!nt)
      throw e;
    return e;
  };
  var inflt = function(dat, st, buf, dict) {
    var sl = dat.length, dl = dict ? dict.length : 0;
    if (!sl || st.f && !st.l)
      return buf || new u8(0);
    var noBuf = !buf;
    var resize = noBuf || st.i != 2;
    var noSt = st.i;
    if (noBuf)
      buf = new u8(sl * 3);
    var cbuf = function(l2) {
      var bl = buf.length;
      if (l2 > bl) {
        var nbuf = new u8(Math.max(bl * 2, l2));
        nbuf.set(buf);
        buf = nbuf;
      }
    };
    var final = st.f || 0, pos = st.p || 0, bt = st.b || 0, lm = st.l, dm = st.d, lbt = st.m, dbt = st.n;
    var tbts = sl * 8;
    do {
      if (!lm) {
        final = bits(dat, pos, 1);
        var type = bits(dat, pos + 1, 3);
        pos += 3;
        if (!type) {
          var s = shft(pos) + 4, l = dat[s - 4] | dat[s - 3] << 8, t = s + l;
          if (t > sl) {
            if (noSt)
              err(0);
            break;
          }
          if (resize)
            cbuf(bt + l);
          buf.set(dat.subarray(s, t), bt);
          st.b = bt += l, st.p = pos = t * 8, st.f = final;
          continue;
        } else if (type == 1)
          lm = flrm, dm = fdrm, lbt = 9, dbt = 5;
        else if (type == 2) {
          var hLit = bits(dat, pos, 31) + 257, hcLen = bits(dat, pos + 10, 15) + 4;
          var tl = hLit + bits(dat, pos + 5, 31) + 1;
          pos += 14;
          var ldt = new u8(tl);
          var clt = new u8(19);
          for (var i = 0; i < hcLen; ++i) {
            clt[clim[i]] = bits(dat, pos + i * 3, 7);
          }
          pos += hcLen * 3;
          var clb = max(clt), clbmsk = (1 << clb) - 1;
          var clm = hMap(clt, clb, 1);
          for (var i = 0; i < tl; ) {
            var r = clm[bits(dat, pos, clbmsk)];
            pos += r & 15;
            var s = r >> 4;
            if (s < 16) {
              ldt[i++] = s;
            } else {
              var c = 0, n = 0;
              if (s == 16)
                n = 3 + bits(dat, pos, 3), pos += 2, c = ldt[i - 1];
              else if (s == 17)
                n = 3 + bits(dat, pos, 7), pos += 3;
              else if (s == 18)
                n = 11 + bits(dat, pos, 127), pos += 7;
              while (n--)
                ldt[i++] = c;
            }
          }
          var lt = ldt.subarray(0, hLit), dt = ldt.subarray(hLit);
          lbt = max(lt);
          dbt = max(dt);
          lm = hMap(lt, lbt, 1);
          dm = hMap(dt, dbt, 1);
        } else
          err(1);
        if (pos > tbts) {
          if (noSt)
            err(0);
          break;
        }
      }
      if (resize)
        cbuf(bt + 131072);
      var lms = (1 << lbt) - 1, dms = (1 << dbt) - 1;
      var lpos = pos;
      for (; ; lpos = pos) {
        var c = lm[bits16(dat, pos) & lms], sym = c >> 4;
        pos += c & 15;
        if (pos > tbts) {
          if (noSt)
            err(0);
          break;
        }
        if (!c)
          err(2);
        if (sym < 256)
          buf[bt++] = sym;
        else if (sym == 256) {
          lpos = pos, lm = null;
          break;
        } else {
          var add = sym - 254;
          if (sym > 264) {
            var i = sym - 257, b = fleb[i];
            add = bits(dat, pos, (1 << b) - 1) + fl[i];
            pos += b;
          }
          var d = dm[bits16(dat, pos) & dms], dsym = d >> 4;
          if (!d)
            err(3);
          pos += d & 15;
          var dt = fd[dsym];
          if (dsym > 3) {
            var b = fdeb[dsym];
            dt += bits16(dat, pos) & (1 << b) - 1, pos += b;
          }
          if (pos > tbts) {
            if (noSt)
              err(0);
            break;
          }
          if (resize)
            cbuf(bt + 131072);
          var end = bt + add;
          if (bt < dt) {
            var shift = dl - dt, dend = Math.min(dt, end);
            if (shift + bt < 0)
              err(3);
            for (; bt < dend; ++bt)
              buf[bt] = dict[shift + bt];
          }
          for (; bt < end; ++bt)
            buf[bt] = buf[bt - dt];
        }
      }
      st.l = lm, st.p = lpos, st.b = bt, st.f = final;
      if (lm)
        final = 1, st.m = lbt, st.d = dm, st.n = dbt;
    } while (!final);
    return bt != buf.length && noBuf ? slc(buf, 0, bt) : buf.subarray(0, bt);
  };
  var et = /* @__PURE__ */ new u8(0);
  var Inflate = /* @__PURE__ */ (function() {
    function Inflate2(opts, cb) {
      if (typeof opts == "function")
        cb = opts, opts = {};
      this.ondata = cb;
      var dict = opts && opts.dictionary && opts.dictionary.subarray(-32768);
      this.s = { i: 0, b: dict ? dict.length : 0 };
      this.o = new u8(32768);
      this.p = new u8(0);
      if (dict)
        this.o.set(dict);
    }
    Inflate2.prototype.e = function(c) {
      if (!this.ondata)
        err(5);
      if (this.d)
        err(4);
      if (!this.p.length)
        this.p = c;
      else if (c.length) {
        var n = new u8(this.p.length + c.length);
        n.set(this.p), n.set(c, this.p.length), this.p = n;
      }
    };
    Inflate2.prototype.c = function(final) {
      this.s.i = +(this.d = final || false);
      var bts = this.s.b;
      var dt = inflt(this.p, this.s, this.o);
      this.ondata(slc(dt, bts, this.s.b), this.d);
      this.o = slc(dt, this.s.b - 32768), this.s.b = this.o.length;
      this.p = slc(this.p, this.s.p / 8 | 0), this.s.p &= 7;
    };
    Inflate2.prototype.push = function(chunk, final) {
      this.e(chunk), this.c(final);
    };
    return Inflate2;
  })();
  var td = typeof TextDecoder != "undefined" && /* @__PURE__ */ new TextDecoder();
  var tds = 0;
  try {
    td.decode(et, { stream: true });
    tds = 1;
  } catch (e) {
  }

  // src/proto/grpc.ts
  var MAX_GRPC_FRAME_BYTES = 4 * 1024 * 1024;
  var MAX_GRPC_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
  var GZIP_MIN_BYTES = 18;
  var GZIP_STREAM_CHUNK_BYTES = 4096;
  var FAST_GZIP_THRESHOLD_BYTES = 16 * 1024;
  var CRC32_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 3988292384 ^ c >>> 1 : c >>> 1;
    }
    CRC32_TABLE[i] = c >>> 0;
  }
  function updateCrc32(current, chunk) {
    let c = (current ^ 4294967295) >>> 0;
    for (let i = 0; i < chunk.length; i += 1) {
      c = (CRC32_TABLE[(c ^ chunk[i]) & 255] ^ c >>> 8) >>> 0;
    }
    return (c ^ 4294967295) >>> 0;
  }
  function readUint16LE(buf, offset) {
    return buf[offset] | buf[offset + 1] << 8;
  }
  function readUint32LE(buf, offset) {
    return (buf[offset] | buf[offset + 1] << 8 | buf[offset + 2] << 16 | buf[offset + 3] << 24) >>> 0;
  }
  function parseGzipHeader(buf, start) {
    if (start + 10 > buf.length) {
      return null;
    }
    if (buf[start] !== 31 || buf[start + 1] !== 139 || buf[start + 2] !== 8) {
      return null;
    }
    const flg = buf[start + 3];
    if ((flg & 224) !== 0) {
      return null;
    }
    let pos = start + 10;
    if ((flg & 4) !== 0) {
      if (pos + 2 > buf.length) return null;
      const xlen = readUint16LE(buf, pos);
      pos += 2 + xlen;
      if (pos > buf.length) return null;
    }
    if ((flg & 8) !== 0) {
      while (pos < buf.length && buf[pos] !== 0) {
        pos += 1;
      }
      if (pos >= buf.length) return null;
      pos += 1;
    }
    if ((flg & 16) !== 0) {
      while (pos < buf.length && buf[pos] !== 0) {
        pos += 1;
      }
      if (pos >= buf.length) return null;
      pos += 1;
    }
    if ((flg & 2) !== 0) {
      if (pos + 2 > buf.length) return null;
      const expectedCrc16 = readUint16LE(buf, pos);
      const actualCrc16 = updateCrc32(0, buf.subarray(start, pos)) & 65535;
      if (expectedCrc16 !== actualCrc16) return null;
      pos += 2;
    }
    if (pos + 8 > buf.length) {
      return null;
    }
    return pos;
  }
  function boundedGunzip(rawPayload, maxDecompressedBytes = MAX_GRPC_DECOMPRESSED_BYTES) {
    if (rawPayload.length < GZIP_MIN_BYTES) {
      return null;
    }
    const allChunks = [];
    let totalBytes = 0;
    let offset = 0;
    while (offset < rawPayload.length) {
      const deflateStart = parseGzipHeader(rawPayload, offset);
      if (deflateStart === null) {
        return null;
      }
      let memberBytes = 0;
      let memberCrc = 0;
      let limitExceeded = false;
      const inflator = new Inflate((chunk) => {
        if (chunk.length > 0) {
          memberBytes += chunk.length;
          totalBytes += chunk.length;
          if (totalBytes > maxDecompressedBytes) {
            limitExceeded = true;
            throw new Error("GRPC_DECOMPRESS_LIMIT_EXCEEDED");
          }
          memberCrc = updateCrc32(memberCrc, chunk);
          allChunks.push(chunk.slice());
        }
      });
      const internal = inflator;
      let pushedEnd = deflateStart;
      try {
        while (pushedEnd < rawPayload.length) {
          const chunkEnd = Math.min(pushedEnd + GZIP_STREAM_CHUNK_BYTES, rawPayload.length);
          inflator.push(rawPayload.subarray(pushedEnd, chunkEnd), false);
          pushedEnd = chunkEnd;
          if (limitExceeded) {
            return null;
          }
          if (internal.s?.f && !internal.s.l) {
            break;
          }
        }
      } catch {
        return null;
      }
      if (limitExceeded) {
        return null;
      }
      const state = internal.s;
      const pending = internal.p;
      if (!state || !state.f || state.l || !(pending instanceof Uint8Array)) {
        return null;
      }
      const bitPos = typeof state.p === "number" ? state.p : 0;
      const padBytes = bitPos + 7 >> 3;
      const unconsumedInPending = pending.length - padBytes;
      if (unconsumedInPending < 0) {
        return null;
      }
      const deflateEnd = pushedEnd - unconsumedInPending;
      if (deflateEnd < deflateStart || deflateEnd + 8 > rawPayload.length) {
        return null;
      }
      const expectedCrc = readUint32LE(rawPayload, deflateEnd);
      const expectedIsize = readUint32LE(rawPayload, deflateEnd + 4);
      if (memberCrc >>> 0 !== expectedCrc || memberBytes >>> 0 !== expectedIsize) {
        return null;
      }
      offset = deflateEnd + 8;
    }
    if (offset !== rawPayload.length) {
      return null;
    }
    const out = new Uint8Array(totalBytes);
    let pos = 0;
    for (const chunk of allChunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    return out;
  }
  function unwrapGrpcFrame(body, httpStatus, options = {}) {
    if (typeof httpStatus === "number" && httpStatus !== 200) {
      return null;
    }
    if (!(body instanceof Uint8Array) || body.length < 5) {
      return null;
    }
    const maxFrameBytes = options.maxFrameBytes ?? MAX_GRPC_FRAME_BYTES;
    const maxDecompressedBytes = options.maxDecompressedBytes ?? MAX_GRPC_DECOMPRESSED_BYTES;
    const flag = body[0];
    if (flag !== 0 && flag !== 1) {
      return null;
    }
    const frameLen = (body[1] << 24 >>> 0) + (body[2] << 16) + (body[3] << 8) + body[4] >>> 0;
    if (frameLen > maxFrameBytes || 5 + frameLen > body.length) {
      return null;
    }
    const rawPayload = body.subarray(5, 5 + frameLen);
    const trailing = body.subarray(5 + frameLen);
    let payload;
    if (flag === 1) {
      if (rawPayload.length === 0) {
        payload = new Uint8Array(0);
      } else {
        const decompressed = boundedGunzip(rawPayload, maxDecompressedBytes);
        if (!decompressed) {
          return null;
        }
        payload = decompressed;
      }
    } else {
      if (frameLen > maxDecompressedBytes) {
        return null;
      }
      payload = rawPayload;
    }
    return {
      compressedFlag: flag,
      payload,
      trailing
    };
  }

  // src/proto/wire.ts
  var WIRE_TYPE_VARINT = 0;
  var WIRE_TYPE_FIXED64 = 1;
  var WIRE_TYPE_BYTES = 2;
  var WIRE_TYPE_FIXED32 = 5;
  var globalCodecs = globalThis;
  var cachedEncoder = typeof globalCodecs.TextEncoder === "function" ? new globalCodecs.TextEncoder() : null;
  var cachedDecoder = typeof globalCodecs.TextDecoder === "function" ? new globalCodecs.TextDecoder() : null;
  function readVarint(buf, offset) {
    let result = 0n;
    let shift = 0n;
    let pos = offset;
    while (pos < buf.length) {
      const byte = buf[pos];
      pos += 1;
      result |= BigInt(byte & 127) << shift;
      if ((byte & 128) === 0) {
        return { value: BigInt.asUintN(64, result), nextOffset: pos };
      }
      shift += 7n;
      if (shift >= 70n) {
        throw new Error("Protobuf varint exceeds 10 bytes");
      }
    }
    throw new Error("Truncated protobuf varint");
  }
  function decodeFields(buf) {
    const fields = [];
    let offset = 0;
    while (offset < buf.length) {
      const startOffset = offset;
      const tagRes = readVarint(buf, offset);
      offset = tagRes.nextOffset;
      const tag = tagRes.value;
      const wireTypeNum = Number(tag & 0x7n);
      const fieldNumber = Number(tag >> 3n);
      if (fieldNumber <= 0) {
        throw new Error(`Invalid protobuf field number: ${fieldNumber}`);
      }
      if (wireTypeNum === WIRE_TYPE_VARINT) {
        const valRes = readVarint(buf, offset);
        offset = valRes.nextOffset;
        fields.push({
          fieldNumber,
          wireType: WIRE_TYPE_VARINT,
          varint: valRes.value,
          raw: buf.subarray(startOffset, offset)
        });
      } else if (wireTypeNum === WIRE_TYPE_FIXED64) {
        if (offset + 8 > buf.length) {
          throw new Error("Truncated protobuf fixed64 field");
        }
        const bytes = buf.subarray(offset, offset + 8);
        offset += 8;
        fields.push({
          fieldNumber,
          wireType: WIRE_TYPE_FIXED64,
          bytes,
          raw: buf.subarray(startOffset, offset)
        });
      } else if (wireTypeNum === WIRE_TYPE_BYTES) {
        const lenRes = readVarint(buf, offset);
        offset = lenRes.nextOffset;
        const len = Number(lenRes.value);
        if (!Number.isSafeInteger(len) || len < 0 || offset + len > buf.length) {
          throw new Error(`Truncated protobuf length-delimited field (len=${len})`);
        }
        const bytes = buf.subarray(offset, offset + len);
        offset += len;
        fields.push({
          fieldNumber,
          wireType: WIRE_TYPE_BYTES,
          bytes,
          raw: buf.subarray(startOffset, offset)
        });
      } else if (wireTypeNum === WIRE_TYPE_FIXED32) {
        if (offset + 4 > buf.length) {
          throw new Error("Truncated protobuf fixed32 field");
        }
        const bytes = buf.subarray(offset, offset + 4);
        offset += 4;
        fields.push({
          fieldNumber,
          wireType: WIRE_TYPE_FIXED32,
          bytes,
          raw: buf.subarray(startOffset, offset)
        });
      } else {
        throw new Error(`Unsupported protobuf wireType: ${wireTypeNum}`);
      }
    }
    return fields;
  }
  function getLastVarint(fields, fieldNumber) {
    for (let i = fields.length - 1; i >= 0; i -= 1) {
      const f = fields[i];
      if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_VARINT) {
        return f.varint;
      }
    }
    return void 0;
  }

  // src/sponsorblock/bvid.ts
  var XOR_CODE = 23442827791579n;
  var MASK_CODE = 2251799813685247n;
  var MAX_AID = 1n << 51n;
  var BASE = 58n;
  var ALPHABET = "FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf";
  var CHAR_MAP = /* @__PURE__ */ new Map();
  for (let i = 0; i < ALPHABET.length; i += 1) {
    CHAR_MAP.set(ALPHABET[i], BigInt(i));
  }
  function aidToBvid(aidInput) {
    const aid = typeof aidInput === "bigint" ? aidInput : BigInt(aidInput);
    if (aid <= 0n || aid >= MAX_AID) {
      throw new RangeError(`aid out of valid range: ${aid.toString()}`);
    }
    const chars = ["B", "V", "1", "0", "0", "0", "0", "0", "0", "0", "0", "0"];
    let idx = 11;
    let tmp = (MAX_AID | aid) ^ XOR_CODE;
    while (tmp > 0n && idx >= 3) {
      chars[idx] = ALPHABET[Number(tmp % BASE)];
      tmp /= BASE;
      idx -= 1;
    }
    const t3 = chars[3];
    chars[3] = chars[9];
    chars[9] = t3;
    const t4 = chars[4];
    chars[4] = chars[7];
    chars[7] = t4;
    return chars.join("");
  }
  function bvidToAid(bvid) {
    if (typeof bvid !== "string" || bvid.length !== 12 || !bvid.startsWith("BV1")) {
      throw new Error(`Invalid BVID format: ${bvid}`);
    }
    const chars = bvid.split("");
    const t3 = chars[3];
    chars[3] = chars[9];
    chars[9] = t3;
    const t4 = chars[4];
    chars[4] = chars[7];
    chars[7] = t4;
    let tmp = 0n;
    for (let i = 3; i < 12; i += 1) {
      const val = CHAR_MAP.get(chars[i]);
      if (val === void 0) {
        throw new Error(`Invalid BVID character '${chars[i]}' at index ${i}`);
      }
      tmp = tmp * BASE + val;
    }
    return tmp & MASK_CODE ^ XOR_CODE;
  }

  // src/sponsorblock/client.ts
  var CACHE_STORE_KEY = "bsb:cache:v1";
  var MAX_CACHE_ENTRIES = 30;
  var CACHE_TTL_MS = 10 * 60 * 1e3;
  var ERROR_COOLDOWN_MS = 30 * 1e3;
  var BSB_TIMEOUT_MS = 3e3;
  var BSB_DM_PREFETCH_TIMEOUT_MS = 1500;
  function normalizeBsbServer(raw) {
    if (typeof raw !== "string") {
      return DEFAULT_BSB_SERVER;
    }
    let candidate = raw.trim();
    if (!candidate) {
      return DEFAULT_BSB_SERVER;
    }
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(candidate);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== "http" && scheme !== "https") {
        return DEFAULT_BSB_SERVER;
      }
      if (!/^https?:\/\//i.test(candidate)) {
        return DEFAULT_BSB_SERVER;
      }
    } else {
      candidate = `https://${candidate}`;
    }
    const parsed = /^(https?):\/\/([^/\s?#]+)(\/[^\s?#]*)?$/i.exec(candidate);
    if (!parsed) {
      return DEFAULT_BSB_SERVER;
    }
    const protocol = parsed[1].toLowerCase();
    const host = parsed[2];
    const pathPart = (parsed[3] ?? "").replace(/\/+$/, "");
    if (!host || host.includes("@")) {
      return DEFAULT_BSB_SERVER;
    }
    return `${protocol}://${host}${pathPart}`;
  }
  function buildSkipSegmentsUrl(serverRaw, bvid, categories) {
    const base = normalizeBsbServer(serverRaw);
    const cats = categories.length > 0 ? categories : DEFAULT_BSB_CATEGORIES;
    return `${base}/api/skipSegments?videoID=${encodeURIComponent(bvid)}&categories=${encodeURIComponent(
      JSON.stringify(cats)
    )}`;
  }
  function parseAndMergeSegments(rawBody, requestCid) {
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) {
      return [];
    }
    const reqCidStr = requestCid && requestCid !== "0" ? String(requestCid) : "";
    const valid = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item;
      if (rec.actionType !== "skip") continue;
      if (!Array.isArray(rec.segment) || rec.segment.length < 2) continue;
      const start = Number(rec.segment[0]);
      const end = Number(rec.segment[1]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 1) {
        continue;
      }
      const itemCidRaw = rec.cid;
      const itemCidStr = itemCidRaw !== void 0 && itemCidRaw !== null && String(itemCidRaw) !== "0" ? String(itemCidRaw).trim() : "";
      if (reqCidStr && itemCidStr && itemCidStr !== reqCidStr) {
        continue;
      }
      const seg = {
        start,
        end,
        category: typeof rec.category === "string" && rec.category ? rec.category : "sponsor",
        uuid: typeof rec.UUID === "string" ? rec.UUID : void 0
      };
      const rawDuration = Number(rec.videoDuration);
      if (Number.isFinite(rawDuration) && rawDuration > 0) {
        seg.videoDuration = rawDuration;
      }
      valid.push(seg);
    }
    if (valid.length <= 1) {
      return valid;
    }
    valid.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const seg of valid) {
      const prev = merged[merged.length - 1];
      if (!prev) {
        merged.push({ ...seg });
        continue;
      }
      if (seg.category === prev.category && seg.start <= prev.end) {
        if (seg.end > prev.end) {
          prev.end = seg.end;
        }
        if (seg.videoDuration !== void 0 && (prev.videoDuration === void 0 || seg.videoDuration > prev.videoDuration)) {
          prev.videoDuration = seg.videoDuration;
        }
        continue;
      }
      if (seg.start >= prev.end) {
        merged.push({ ...seg });
        continue;
      }
      const clippedStart = prev.end;
      if (seg.end - clippedStart >= 1) {
        merged.push({ ...seg, start: clippedStart });
      } else if (seg.videoDuration !== void 0 && (prev.videoDuration === void 0 || seg.videoDuration > prev.videoDuration)) {
        prev.videoDuration = seg.videoDuration;
      }
    }
    return merged;
  }
  function makeCacheKey(server, categories, bvid, cid) {
    return `${server}|${categories.join(",")}|${bvid}|${cid}`;
  }
  function readCacheMap(now) {
    const raw = storeRead(CACHE_STORE_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (!v || typeof v !== "object") continue;
        const entry = v;
        if (!Array.isArray(entry.segments) || typeof entry.ts !== "number") continue;
        if (typeof entry.errUntil === "number") {
          if (Number.isFinite(entry.errUntil) && now < entry.errUntil && entry.errUntil - now <= ERROR_COOLDOWN_MS + 5e3) {
            out[k] = entry;
          }
          continue;
        }
        if (now - entry.ts < CACHE_TTL_MS) {
          out[k] = entry;
        }
      }
      return out;
    } catch {
      return {};
    }
  }
  function writeCacheMap(map) {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      storeDelete(CACHE_STORE_KEY);
      return;
    }
    if (entries.length > MAX_CACHE_ENTRIES) {
      entries.sort((a, b) => a[1].ts - b[1].ts);
      const trimmed = entries.slice(entries.length - MAX_CACHE_ENTRIES);
      const bounded = {};
      for (const [k, v] of trimmed) {
        bounded[k] = v;
      }
      storeWrite(CACHE_STORE_KEY, JSON.stringify(bounded));
      return;
    }
    storeWrite(CACHE_STORE_KEY, JSON.stringify(map));
  }
  function readCachedSegments(serverRaw, categories, bvid, cid, now = Date.now()) {
    const server = normalizeBsbServer(serverRaw);
    const key = makeCacheKey(server, categories, bvid, cid);
    const map = readCacheMap(now);
    const entry = map[key];
    if (!entry) return null;
    if (entry.errUntil === void 0) {
      entry.ts = now;
      writeCacheMap(map);
    }
    return entry.segments;
  }
  function writeCachedSegments(serverRaw, categories, bvid, cid, segments, now = Date.now()) {
    const server = normalizeBsbServer(serverRaw);
    const key = makeCacheKey(server, categories, bvid, cid);
    const map = readCacheMap(now);
    map[key] = { segments, ts: now };
    writeCacheMap(map);
  }
  function writeErrorCooldown(serverRaw, categories, bvid, cid, now) {
    const server = normalizeBsbServer(serverRaw);
    const key = makeCacheKey(server, categories, bvid, cid);
    const map = readCacheMap(now);
    map[key] = { segments: [], ts: now, errUntil: now + ERROR_COOLDOWN_MS };
    writeCacheMap(map);
  }
  async function fetchSegmentsForVideo(config, bvid, cid, logger, now = Date.now(), timeoutMs = BSB_TIMEOUT_MS) {
    const cached = readCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, now);
    if (cached !== null) {
      logger.debug(`SponsorBlock cache hit for ${bvid} (cid=${cid}): ${cached.length} segments`);
      return cached;
    }
    const url = buildSkipSegmentsUrl(config.bsbServer, bvid, config.bsbCategories);
    logger.debug(`Fetching SponsorBlock segments: ${url}`);
    const res = await httpGet(url, { Accept: "application/json" }, timeoutMs);
    if (res.error) {
      logger.warn(`SponsorBlock fetch failed for ${bvid}:`, res.error);
      writeErrorCooldown(config.bsbServer, config.bsbCategories, bvid, cid, now);
      return [];
    }
    if (res.status === 404) {
      writeCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, [], now);
      logger.debug(`SponsorBlock no segments (404) for ${bvid}`);
      return [];
    }
    if (res.status !== 200) {
      logger.warn(`SponsorBlock unexpected HTTP ${res.status} for ${bvid}`);
      if (res.status === 0 || res.status >= 500 || res.status === 429) {
        writeErrorCooldown(config.bsbServer, config.bsbCategories, bvid, cid, now);
      }
      return [];
    }
    const segments = parseAndMergeSegments(res.body, cid);
    writeCachedSegments(config.bsbServer, config.bsbCategories, bvid, cid, segments, now);
    logger.info(`SponsorBlock fetched ${segments.length} segment(s) for ${bvid} (cid=${cid})`);
    return segments;
  }

  // src/handlers/sponsorblock.ts
  var BVID_REGEX = /^BV1[0-9A-Za-z]{9}$/;
  var TRACE_SLOT_PREFIX = "bsb:tslot:v3:";
  var TRACE_SLOT_COUNT = 32;
  var MAX_RECORDS_PER_SLOT = 2;
  var TRACE_TTL_MS = 60 * 1e3;
  var TRACE_FUTURE_SKEW_MS = 5 * 1e3;
  var TRACE_REJECT_MAX_AHEAD_MS = TRACE_TTL_MS + TRACE_FUTURE_SKEW_MS;
  var MIN_TRACE_ID_LEN = 8;
  var MAX_TRACE_ID_LEN = 128;
  var NOTIFY_DEDUP_TTL_MS = 120 * 1e3;
  var PATH_VIEWUNITE_VIEW_PROGRESS = "/bilibili.app.viewunite.v1.View/ViewProgress";
  var PATH_LEGACY_VIEW_PROGRESS = "/bilibili.app.view.v1.View/ViewProgress";
  var PATH_DM_SEG_MOBILE = "/bilibili.community.service.dm.v1.DM/DmSegMobile";
  function extractUrlPathname(url) {
    const noHash = url.split("#", 1)[0] ?? url;
    const noQuery = noHash.split("?", 1)[0] ?? noHash;
    const schemeIdx = noQuery.indexOf("://");
    if (schemeIdx !== -1) {
      const slashIdx = noQuery.indexOf("/", schemeIdx + 3);
      return slashIdx === -1 ? "" : noQuery.slice(slashIdx);
    }
    return noQuery;
  }
  function parsePositiveBigInt(value) {
    if (!value || !/^\d+$/.test(value.trim())) return null;
    try {
      const parsed = BigInt(value.trim());
      return parsed > 0n ? parsed : null;
    } catch {
      return null;
    }
  }
  function parseQueryParams(url) {
    const out = {};
    const qIdx = url.indexOf("?");
    if (qIdx === -1) return out;
    const hashIdx = url.indexOf("#", qIdx);
    const query = hashIdx === -1 ? url.slice(qIdx + 1) : url.slice(qIdx + 1, hashIdx);
    for (const pair of query.split("&")) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx <= 0) continue;
      let key = pair.slice(0, eqIdx);
      let val = pair.slice(eqIdx + 1);
      try {
        key = decodeURIComponent(key);
        val = decodeURIComponent(val);
      } catch {
      }
      out[key.toLowerCase()] = val;
    }
    return out;
  }
  function getHeaderCaseInsensitive(headers, name) {
    if (!headers) return void 0;
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
    return void 0;
  }
  function extractValidTraceId(headers) {
    const raw = getHeaderCaseInsensitive(headers, "x-bili-trace-id");
    if (!raw) return null;
    if (raw.length < MIN_TRACE_ID_LEN || raw.length > MAX_TRACE_ID_LEN) return null;
    if (/[\s\r\n\0]/.test(raw)) return null;
    return raw;
  }
  function hash32Fnv1a(input) {
    let h = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  function makeTraceCompoundKey(endpointKind, traceId) {
    return `${endpointKind}:${traceId}`;
  }
  function getTraceSlotIndex(endpointKind, traceId) {
    return hash32Fnv1a(makeTraceCompoundKey(endpointKind, traceId)) & TRACE_SLOT_COUNT - 1;
  }
  function isValidTraceTimestamp(ts, now) {
    return typeof ts === "number" && Number.isFinite(ts) && ts <= now + TRACE_FUTURE_SKEW_MS && now - ts < TRACE_TTL_MS;
  }
  function parseSlotRecordItem(rawItem, now) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return null;
    const rec = rawItem;
    if (typeof rec.k !== "string" || rec.k.length === 0) return null;
    if (!isValidTraceTimestamp(rec.ts, now)) return null;
    if (rec.conflict === true) {
      return { k: rec.k, conflict: true, ts: rec.ts };
    }
    if (rec.consumed === true) {
      return { k: rec.k, consumed: true, ts: rec.ts };
    }
    if (typeof rec.aid === "string" && parsePositiveBigInt(rec.aid) !== null && typeof rec.bvid === "string" && BVID_REGEX.test(rec.bvid) && typeof rec.cid === "string" && parsePositiveBigInt(rec.cid) !== null && typeof rec.segmentIndex === "number" && Number.isInteger(rec.segmentIndex) && rec.segmentIndex >= 1) {
      const out = {
        k: rec.k,
        aid: rec.aid,
        bvid: rec.bvid,
        cid: rec.cid,
        segmentIndex: rec.segmentIndex,
        ts: rec.ts
      };
      if (typeof rec.windowStartMs === "number" && typeof rec.windowEndMs === "number" && Number.isInteger(rec.windowStartMs) && Number.isInteger(rec.windowEndMs) && rec.windowStartMs >= 0 && rec.windowEndMs > rec.windowStartMs) {
        out.windowStartMs = rec.windowStartMs;
        out.windowEndMs = rec.windowEndMs;
      }
      return out;
    }
    return null;
  }
  function parseAndFilterSlot(raw, now) {
    if (raw === null) {
      return { entries: [], rejectedUntil: void 0, hadData: false, dirty: false };
    }
    if (raw.length === 0) {
      return { entries: [], rejectedUntil: void 0, hadData: true, dirty: true };
    }
    try {
      const parsed = JSON.parse(raw);
      let rawEntries;
      let rawRejectedUntil;
      let dirty = false;
      if (Array.isArray(parsed)) {
        rawEntries = parsed;
        rawRejectedUntil = void 0;
        dirty = true;
      } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.e)) {
        rawEntries = parsed.e;
        rawRejectedUntil = parsed.r;
      } else {
        return { entries: [], rejectedUntil: void 0, hadData: true, dirty: true };
      }
      const entries = [];
      const seen = /* @__PURE__ */ new Set();
      for (const item of rawEntries) {
        const valid = parseSlotRecordItem(item, now);
        if (!valid || seen.has(valid.k)) {
          dirty = true;
          continue;
        }
        seen.add(valid.k);
        entries.push(valid);
      }
      let rejectedUntil;
      if (typeof rawRejectedUntil === "number" && Number.isFinite(rawRejectedUntil) && rawRejectedUntil > now && rawRejectedUntil <= now + TRACE_REJECT_MAX_AHEAD_MS) {
        rejectedUntil = rawRejectedUntil;
      } else if (rawRejectedUntil !== void 0) {
        dirty = true;
      }
      return { entries, rejectedUntil, hadData: true, dirty };
    } catch {
      return { entries: [], rejectedUntil: void 0, hadData: true, dirty: true };
    }
  }
  function writeOrDeleteSlot(slotKey, entries, rejectedUntil) {
    if (entries.length === 0 && rejectedUntil === void 0) {
      return storeDelete(slotKey);
    }
    const payload = rejectedUntil !== void 0 ? { e: entries, r: rejectedUntil } : { e: entries };
    return storeWrite(slotKey, JSON.stringify(payload));
  }
  function identitiesEqual(a, b) {
    return a.aid === b.aid && a.bvid === b.bvid && a.cid === b.cid && a.segmentIndex === b.segmentIndex && a.windowStartMs === b.windowStartMs && a.windowEndMs === b.windowEndMs;
  }
  function sweepExpiredOtherSlots(skipSlot, now) {
    for (let s = 0; s < TRACE_SLOT_COUNT; s += 1) {
      if (s === skipSlot) continue;
      const slotKey = `${TRACE_SLOT_PREFIX}${s}`;
      const raw = storeRead(slotKey);
      if (raw === null) continue;
      const parsed = parseAndFilterSlot(raw, now);
      if (parsed.entries.length === 0 && parsed.rejectedUntil === void 0) {
        storeDelete(slotKey);
      } else if (parsed.dirty) {
        writeOrDeleteSlot(slotKey, parsed.entries, parsed.rejectedUntil);
      }
    }
  }
  function recordTraceIdentity(endpointKind, traceId, identity, now = Date.now()) {
    const compoundKey = makeTraceCompoundKey(endpointKind, traceId);
    const slotIdx = getTraceSlotIndex(endpointKind, traceId);
    const slotKey = `${TRACE_SLOT_PREFIX}${slotIdx}`;
    sweepExpiredOtherSlots(slotIdx, now);
    const parsed = parseAndFilterSlot(storeRead(slotKey), now);
    const entries = [...parsed.entries];
    const rejectedUntil = parsed.rejectedUntil;
    const existingIdx = entries.findIndex((r) => r.k === compoundKey);
    if (existingIdx !== -1) {
      const existing = entries[existingIdx];
      if (existing.conflict === true || existing.consumed === true || !identitiesEqual(existing, identity)) {
        entries[existingIdx] = { k: compoundKey, conflict: true, ts: now };
        const ok = writeOrDeleteSlot(slotKey, entries, rejectedUntil);
        if (!ok) {
          storeDelete(slotKey);
        }
        return;
      }
      const refreshed = {
        k: compoundKey,
        aid: identity.aid,
        bvid: identity.bvid,
        cid: identity.cid,
        segmentIndex: identity.segmentIndex,
        ts: now
      };
      if (identity.windowStartMs !== void 0 && identity.windowEndMs !== void 0) {
        refreshed.windowStartMs = identity.windowStartMs;
        refreshed.windowEndMs = identity.windowEndMs;
      }
      entries[existingIdx] = refreshed;
      writeOrDeleteSlot(slotKey, entries, rejectedUntil);
      return;
    }
    if (entries.length >= MAX_RECORDS_PER_SLOT || rejectedUntil !== void 0) {
      const nextRejectedUntil = Math.max(rejectedUntil ?? 0, now + TRACE_TTL_MS);
      writeOrDeleteSlot(slotKey, entries, nextRejectedUntil);
      return;
    }
    const created = {
      k: compoundKey,
      aid: identity.aid,
      bvid: identity.bvid,
      cid: identity.cid,
      segmentIndex: identity.segmentIndex,
      ts: now
    };
    if (identity.windowStartMs !== void 0 && identity.windowEndMs !== void 0) {
      created.windowStartMs = identity.windowStartMs;
      created.windowEndMs = identity.windowEndMs;
    }
    entries.push(created);
    writeOrDeleteSlot(slotKey, entries, void 0);
  }
  function decodeViewProgressReq(reqBody) {
    const frame = unwrapGrpcFrame(reqBody);
    if (!frame || frame.payload.length === 0) return null;
    try {
      const fields = decodeFields(frame.payload);
      const aid = getLastVarint(fields, 1);
      const cid = getLastVarint(fields, 2);
      if (!aid || aid <= 0n || !cid || cid <= 0n) return null;
      return { aid, cid };
    } catch {
      return null;
    }
  }
  function decodeDmSegMobileReq(reqBody) {
    const frame = unwrapGrpcFrame(reqBody);
    if (!frame || frame.payload.length === 0) return null;
    try {
      const fields = decodeFields(frame.payload);
      const pid = getLastVarint(fields, 1);
      const oid = getLastVarint(fields, 2);
      const dmType = getLastVarint(fields, 3);
      const segIdx = getLastVarint(fields, 4) ?? 1n;
      const ps = getLastVarint(fields, 6);
      const pe = getLastVarint(fields, 7);
      const pullMode = getLastVarint(fields, 8);
      if (dmType !== 1n || !pid || pid <= 0n || !oid || oid <= 0n) return null;
      const segmentIndex = segIdx >= 1n ? Number(segIdx) : 1;
      const result = { aid: pid, cid: oid, segmentIndex };
      if (pullMode === 1n && ps !== void 0 && pe !== void 0 && pe > ps && pe <= 86400000n) {
        result.windowStartMs = Number(ps);
        result.windowEndMs = Number(pe);
      }
      return result;
    } catch {
      return null;
    }
  }
  function resolveIdentityFromUrlOrHeaders(url, reqHeaders, isDmSeg) {
    const query = parseQueryParams(url);
    if (isDmSeg && query.type !== void 0 && query.type !== "1") {
      return null;
    }
    const rawBvid = query.bvid ?? getHeaderCaseInsensitive(reqHeaders, "x-bili-bvid");
    const rawAid = (isDmSeg ? query.pid : void 0) ?? query.aid ?? getHeaderCaseInsensitive(reqHeaders, "x-bili-aid");
    const rawCid = (isDmSeg ? query.oid : void 0) ?? query.cid ?? getHeaderCaseInsensitive(reqHeaders, "x-bili-cid");
    const rawSegIdx = query.segment_index ?? getHeaderCaseInsensitive(reqHeaders, "x-bili-segment-index");
    const cidBigInt = parsePositiveBigInt(rawCid);
    if (!cidBigInt) {
      return null;
    }
    let bvid = null;
    let aidBigInt = parsePositiveBigInt(rawAid);
    if (rawBvid && BVID_REGEX.test(rawBvid.trim())) {
      bvid = rawBvid.trim();
      if (!aidBigInt) {
        try {
          aidBigInt = bvidToAid(bvid);
        } catch {
          aidBigInt = null;
        }
      }
    } else if (aidBigInt) {
      try {
        bvid = aidToBvid(aidBigInt);
      } catch {
        bvid = null;
      }
    }
    if (!bvid || !aidBigInt || aidBigInt <= 0n) {
      return null;
    }
    const parsedSeg = parsePositiveBigInt(rawSegIdx);
    const segmentIndex = parsedSeg ? Number(parsedSeg) : 1;
    return {
      aid: aidBigInt.toString(),
      bvid,
      cid: cidBigInt.toString(),
      segmentIndex
    };
  }
  async function handleSponsorBlockRequest(url, reqBody, config, logger, reqHeaders, now = Date.now()) {
    if (!config.enableSponsorBlock) return;
    const pathname = extractUrlPathname(url);
    const isDmSeg = pathname === PATH_DM_SEG_MOBILE;
    const isViewProgress = pathname === PATH_VIEWUNITE_VIEW_PROGRESS || pathname === PATH_LEGACY_VIEW_PROGRESS;
    if (!isDmSeg && !isViewProgress) return;
    if (isDmSeg && !config.bsbDanmakuHint) return;
    const endpointKind = isDmSeg ? "dm_seg" : "view_progress";
    let identity = null;
    if (isDmSeg) {
      const decoded = decodeDmSegMobileReq(reqBody);
      if (decoded) {
        try {
          identity = {
            aid: decoded.aid.toString(),
            bvid: aidToBvid(decoded.aid),
            cid: decoded.cid.toString(),
            segmentIndex: decoded.segmentIndex,
            ...decoded.windowStartMs !== void 0 && decoded.windowEndMs !== void 0 ? { windowStartMs: decoded.windowStartMs, windowEndMs: decoded.windowEndMs } : {}
          };
        } catch (err2) {
          logger.warn("Failed to convert aid to bvid:", err2);
        }
      }
    } else {
      const decoded = decodeViewProgressReq(reqBody);
      if (decoded) {
        try {
          identity = {
            aid: decoded.aid.toString(),
            bvid: aidToBvid(decoded.aid),
            cid: decoded.cid.toString(),
            segmentIndex: 1
          };
        } catch (err2) {
          logger.warn("Failed to convert aid to bvid:", err2);
        }
      }
    }
    if (!identity) {
      identity = resolveIdentityFromUrlOrHeaders(url, reqHeaders, isDmSeg);
    }
    if (!identity) {
      return;
    }
    const traceId = extractValidTraceId(reqHeaders);
    if (traceId) {
      recordTraceIdentity(endpointKind, traceId, identity, now);
      logger.debug(`Recorded SponsorBlock trace mapping ${endpointKind}:${traceId} -> ${identity.bvid} (cid=${identity.cid})`);
    }
    await fetchSegmentsForVideo(
      config,
      identity.bvid,
      identity.cid,
      logger,
      now,
      isDmSeg ? BSB_DM_PREFETCH_TIMEOUT_MS : BSB_TIMEOUT_MS
    );
  }

  // src/entries/bilibili.request.ts
  async function main() {
    const config = parseArguments(typeof $argument !== "undefined" ? $argument : void 0);
    const logger = createLogger(config.logLevel, "BiliReq");
    try {
      const url = typeof $request !== "undefined" && typeof $request.url === "string" ? $request.url : "";
      if (!url) {
        safeDone({});
        return;
      }
      await handleSponsorBlockRequest(url, $request?.body, config, logger, $request?.headers);
    } catch (err2) {
      logger.error("Request handler error:", err2);
    }
    safeDone({});
  }
  main().catch((err2) => {
    try {
      console.log(`[BiliReq][ERROR] Unhandled failure: ${String(err2)}`);
    } catch {
    }
    safeDone({});
  });
})();
