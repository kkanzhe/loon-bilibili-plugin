/*
 * Bilibili Purify & SponsorBlock for Loon
 * License: MIT
 * Built from TypeScript clean-room implementation.
 */
"use strict";
(() => {
  // src/proto/wire.ts
  var WIRE_TYPE_VARINT = 0;
  var WIRE_TYPE_FIXED64 = 1;
  var WIRE_TYPE_BYTES = 2;
  var WIRE_TYPE_FIXED32 = 5;
  var globalCodecs = globalThis;
  var cachedEncoder = typeof globalCodecs.TextEncoder === "function" ? new globalCodecs.TextEncoder() : null;
  var cachedDecoder = typeof globalCodecs.TextDecoder === "function" ? new globalCodecs.TextDecoder() : null;
  function encodeUtf8(text) {
    if (cachedEncoder) {
      return cachedEncoder.encode(text);
    }
    const out = [];
    for (let i = 0; i < text.length; i += 1) {
      let cp = text.charCodeAt(i);
      if (cp >= 55296 && cp <= 56319 && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 56320 && next <= 57343) {
          cp = (cp - 55296 << 10) + (next - 56320) + 65536;
          i += 1;
        }
      }
      if (cp <= 127) {
        out.push(cp);
      } else if (cp <= 2047) {
        out.push(192 | cp >> 6, 128 | cp & 63);
      } else if (cp <= 65535) {
        out.push(224 | cp >> 12, 128 | cp >> 6 & 63, 128 | cp & 63);
      } else {
        out.push(
          240 | cp >> 18,
          128 | cp >> 12 & 63,
          128 | cp >> 6 & 63,
          128 | cp & 63
        );
      }
    }
    return new Uint8Array(out);
  }
  function decodeUtf8(bytes) {
    if (cachedDecoder) {
      return cachedDecoder.decode(bytes);
    }
    let result = "";
    let i = 0;
    while (i < bytes.length) {
      const b0 = bytes[i++];
      if (b0 < 128) {
        result += String.fromCharCode(b0);
      } else if ((b0 & 224) === 192 && i < bytes.length) {
        const b1 = bytes[i++];
        result += String.fromCharCode((b0 & 31) << 6 | b1 & 63);
      } else if ((b0 & 240) === 224 && i + 1 < bytes.length) {
        const b1 = bytes[i++];
        const b2 = bytes[i++];
        result += String.fromCharCode((b0 & 15) << 12 | (b1 & 63) << 6 | b2 & 63);
      } else if ((b0 & 248) === 240 && i + 2 < bytes.length) {
        const b1 = bytes[i++];
        const b2 = bytes[i++];
        const b3 = bytes[i++];
        const cp = ((b0 & 7) << 18 | (b1 & 63) << 12 | (b2 & 63) << 6 | b3 & 63) - 65536;
        result += String.fromCharCode(55296 + (cp >> 10), 56320 + (cp & 1023));
      } else {
        result += "�";
      }
    }
    return result;
  }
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
  function writeVarint(value, out) {
    let v = BigInt.asUintN(64, typeof value === "bigint" ? value : BigInt(value));
    while (v >= 0x80n) {
      out.push(Number(v & 0x7fn | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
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
  function encodeFields(fields) {
    const chunks = [];
    let totalLength = 0;
    for (const field of fields) {
      if (field.raw) {
        chunks.push(field.raw);
        totalLength += field.raw.length;
        continue;
      }
      const tag = BigInt(field.fieldNumber) << 3n | BigInt(field.wireType);
      const header = [];
      writeVarint(tag, header);
      if (field.wireType === WIRE_TYPE_VARINT) {
        writeVarint(field.varint ?? 0n, header);
        const chunk = new Uint8Array(header);
        chunks.push(chunk);
        totalLength += chunk.length;
      } else if (field.wireType === WIRE_TYPE_BYTES) {
        const payload = field.bytes ?? new Uint8Array(0);
        writeVarint(payload.length, header);
        const headChunk = new Uint8Array(header);
        chunks.push(headChunk, payload);
        totalLength += headChunk.length + payload.length;
      } else if (field.wireType === WIRE_TYPE_FIXED64) {
        const payload = field.bytes ?? new Uint8Array(8);
        if (payload.length !== 8) {
          throw new Error(`fixed64 field ${field.fieldNumber} must be 8 bytes`);
        }
        const headChunk = new Uint8Array(header);
        chunks.push(headChunk, payload);
        totalLength += headChunk.length + 8;
      } else if (field.wireType === WIRE_TYPE_FIXED32) {
        const payload = field.bytes ?? new Uint8Array(4);
        if (payload.length !== 4) {
          throw new Error(`fixed32 field ${field.fieldNumber} must be 4 bytes`);
        }
        const headChunk = new Uint8Array(header);
        chunks.push(headChunk, payload);
        totalLength += headChunk.length + 4;
      }
    }
    const out = new Uint8Array(totalLength);
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    return out;
  }
  function makeVarintField(fieldNumber, value) {
    return {
      fieldNumber,
      wireType: WIRE_TYPE_VARINT,
      varint: BigInt.asUintN(64, typeof value === "bigint" ? value : BigInt(value))
    };
  }
  function makeBytesField(fieldNumber, bytes) {
    return {
      fieldNumber,
      wireType: WIRE_TYPE_BYTES,
      bytes
    };
  }
  function makeMessageField(fieldNumber, nestedFields) {
    return makeBytesField(fieldNumber, encodeFields(nestedFields));
  }
  function makeStringField(fieldNumber, value) {
    return makeBytesField(fieldNumber, encodeUtf8(value));
  }
  function hasField(fields, fieldNumber) {
    return fields.some((f) => f.fieldNumber === fieldNumber);
  }
  function hasNonEmptyMessageField(fields, fieldNumber) {
    return fields.some(
      (f) => f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && Boolean(f.bytes && f.bytes.length > 0)
    );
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
  function getLastBytes(fields, fieldNumber) {
    for (let i = fields.length - 1; i >= 0; i -= 1) {
      const f = fields[i];
      if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES) {
        return f.bytes;
      }
    }
    return void 0;
  }
  function getLastString(fields, fieldNumber) {
    const bytes = getLastBytes(fields, fieldNumber);
    return bytes ? decodeUtf8(bytes) : void 0;
  }
  function getMergedMessageFields(fields, fieldNumber) {
    const merged = [];
    let instanceCount = 0;
    for (const field of fields) {
      if (field.fieldNumber === fieldNumber && field.wireType === WIRE_TYPE_BYTES && field.bytes) {
        instanceCount += 1;
        if (field.bytes.length > 0) {
          merged.push(...decodeFields(field.bytes));
        }
      }
    }
    return { found: instanceCount > 0, fields: merged, instanceCount };
  }
  function removeFields(fields, fieldNumbers) {
    const set = fieldNumbers instanceof Set ? fieldNumbers : new Set(fieldNumbers);
    const next = [];
    let removed = 0;
    for (const field of fields) {
      if (set.has(field.fieldNumber)) {
        removed += 1;
      } else {
        next.push(field);
      }
    }
    return { fields: next, removed };
  }
  function filterFields(fields, fieldNumber, keepPredicate) {
    const next = [];
    let removed = 0;
    for (const field of fields) {
      if (field.fieldNumber === fieldNumber) {
        if (keepPredicate(field)) {
          next.push(field);
        } else {
          removed += 1;
        }
      } else {
        next.push(field);
      }
    }
    return { fields: next, removed };
  }
  function mapNestedMessageFields(fields, fieldNumber, transformer) {
    let changed = false;
    const next = [];
    for (const field of fields) {
      if (field.fieldNumber === fieldNumber && field.wireType === WIRE_TYPE_BYTES && field.bytes) {
        try {
          const decoded = decodeFields(field.bytes);
          const res = transformer(decoded);
          if (res === null) {
            changed = true;
            continue;
          }
          if (res.changed) {
            changed = true;
            next.push(makeMessageField(fieldNumber, res.fields));
          } else {
            next.push(field);
          }
        } catch {
          next.push(field);
        }
      } else {
        next.push(field);
      }
    }
    return { fields: next, changed };
  }
  function setOrReplaceField(fields, fieldNumber, replacement) {
    let replaced = false;
    const next = [];
    for (const field of fields) {
      if (field.fieldNumber === fieldNumber) {
        if (!replaced) {
          next.push(replacement);
          replaced = true;
        }
      } else {
        next.push(field);
      }
    }
    if (!replaced) {
      next.push(replacement);
    }
    return next;
  }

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
  function getMergedSingularMessageFields(fields, fieldNumber) {
    const merged = [];
    let count = 0;
    for (const f of fields) {
      if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
        count += 1;
        if (f.bytes.length > 0) {
          try {
            merged.push(...decodeFields(f.bytes));
          } catch {
            return null;
          }
        }
      }
    }
    return count > 0 ? merged : null;
  }
  function mapSingularMessageField(fields, fieldNumber, transformer) {
    const merged = getMergedSingularMessageFields(fields, fieldNumber);
    if (merged === null) {
      return { fields, changed: false };
    }
    const res = transformer(merged);
    if (!res.changed) {
      return { fields, changed: false };
    }
    const next = [];
    let replaced = false;
    for (const f of fields) {
      if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
        if (!replaced) {
          next.push(makeMessageField(fieldNumber, res.fields));
          replaced = true;
        }
      } else {
        next.push(f);
      }
    }
    return { fields: next, changed: true };
  }
  function optimizeProtoUrlPair(fields, baseFieldNum, backupFieldNum, options) {
    const baseUrl = getLastString(fields, baseFieldNum) ?? "";
    const backupUrls = [];
    for (const f of fields) {
      if (f.fieldNumber === backupFieldNum && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
        const s = getLastString([f], backupFieldNum);
        if (s) backupUrls.push(s);
      }
    }
    if (!baseUrl && backupUrls.length === 0) {
      return { fields, changed: false };
    }
    const res = optimizeUrlList(baseUrl, backupUrls, options);
    if (!res.changed) {
      return { fields, changed: false };
    }
    const next = [];
    let insertedBase = false;
    let insertedBackups = false;
    for (const f of fields) {
      if (f.fieldNumber === baseFieldNum && f.wireType === WIRE_TYPE_BYTES) {
        if (!insertedBase) {
          next.push(makeStringField(baseFieldNum, res.baseUrl));
          insertedBase = true;
        }
      } else if (f.fieldNumber === backupFieldNum && f.wireType === WIRE_TYPE_BYTES) {
        if (!insertedBackups) {
          for (const bu of res.backupUrls) {
            next.push(makeStringField(backupFieldNum, bu));
          }
          insertedBackups = true;
        }
      } else {
        next.push(f);
      }
    }
    if (!insertedBase && res.baseUrl) {
      next.push(makeStringField(baseFieldNum, res.baseUrl));
    }
    if (!insertedBackups && res.backupUrls.length > 0) {
      for (const bu of res.backupUrls) {
        next.push(makeStringField(backupFieldNum, bu));
      }
    }
    return { fields: next, changed: true };
  }
  function optimizeDashVideoFields(fields, options) {
    return optimizeProtoUrlPair(fields, 1, 2, options);
  }
  function optimizeDashItemFields(fields, options) {
    return optimizeProtoUrlPair(fields, 2, 3, options);
  }
  function optimizeResponseUrlFields(fields, options) {
    return optimizeProtoUrlPair(fields, 4, 5, options);
  }
  var STREAM_ONEOF_CONTENT_FIELDS = /* @__PURE__ */ new Set([2, 3, 4]);
  function resolveActiveStreamOneof(streamFields) {
    let currentFieldNumber = null;
    let activeIndices = [];
    for (let i = 0; i < streamFields.length; i += 1) {
      const f = streamFields[i];
      if (STREAM_ONEOF_CONTENT_FIELDS.has(f.fieldNumber) && f.wireType === WIRE_TYPE_BYTES && f.bytes !== void 0) {
        const fn = f.fieldNumber;
        if (fn !== currentFieldNumber) {
          currentFieldNumber = fn;
          activeIndices = [i];
        } else {
          activeIndices.push(i);
        }
      }
    }
    if (currentFieldNumber === null || activeIndices.length === 0) {
      return null;
    }
    const mergedFields = [];
    for (const idx of activeIndices) {
      const bytes = streamFields[idx].bytes;
      if (bytes.length > 0) {
        try {
          mergedFields.push(...decodeFields(bytes));
        } catch {
          return null;
        }
      }
    }
    return {
      fieldNumber: currentFieldNumber,
      activeIndices,
      mergedFields
    };
  }
  function optimizeStreamFields(streamFields, options) {
    const active = resolveActiveStreamOneof(streamFields);
    if (!active) {
      return { fields: streamFields, changed: false };
    }
    let transformed;
    if (active.fieldNumber === 2) {
      transformed = optimizeDashVideoFields(active.mergedFields, options);
    } else if (active.fieldNumber === 3) {
      transformed = mapNestedMessageFields(
        active.mergedFields,
        1,
        (f) => optimizeResponseUrlFields(f, options)
      );
    } else {
      transformed = mapNestedMessageFields(
        active.mergedFields,
        1,
        (f) => optimizeDashVideoFields(f, options)
      );
    }
    if (!transformed.changed) {
      return { fields: streamFields, changed: false };
    }
    const activeSet = new Set(active.activeIndices);
    const insertAt = active.activeIndices[0];
    const next = [];
    for (let i = 0; i < streamFields.length; i += 1) {
      if (i === insertAt) {
        next.push(makeMessageField(active.fieldNumber, transformed.fields));
      } else if (!activeSet.has(i)) {
        next.push(streamFields[i]);
      }
    }
    return { fields: next, changed: true };
  }
  function optimizeVodOrVideoInfoFields(vodFields, options) {
    let fields = vodFields;
    let changed = false;
    const streamRes = mapNestedMessageFields(
      fields,
      5,
      (streamFields) => optimizeStreamFields(streamFields, options)
    );
    if (streamRes.changed) {
      fields = streamRes.fields;
      changed = true;
    }
    const audioRes = mapNestedMessageFields(fields, 6, (f) => optimizeDashItemFields(f, options));
    if (audioRes.changed) {
      fields = audioRes.fields;
      changed = true;
    }
    const dolbyRes = mapSingularMessageField(
      fields,
      7,
      (dolbyFields) => mapNestedMessageFields(dolbyFields, 2, (f) => optimizeDashItemFields(f, options))
    );
    if (dolbyRes.changed) {
      fields = dolbyRes.fields;
      changed = true;
    }
    const flacRes = mapSingularMessageField(
      fields,
      9,
      (flacFields) => mapSingularMessageField(flacFields, 2, (f) => optimizeDashItemFields(f, options))
    );
    if (flacRes.changed) {
      fields = flacRes.fields;
      changed = true;
    }
    return { fields, changed };
  }
  function optimizePlayViewGrpcPayload(payload, options = {}) {
    if (payload.length === 0) return { payload, changed: false };
    try {
      const rootFields = decodeFields(payload);
      const res = mapSingularMessageField(
        rootFields,
        1,
        (vodFields) => optimizeVodOrVideoInfoFields(vodFields, options)
      );
      if (!res.changed) {
        return { payload, changed: false };
      }
      return { payload: encodeFields(res.fields), changed: true };
    } catch {
      return { payload, changed: false };
    }
  }
  function findSwappableUrlInProtoFields(fields, baseFieldNum, backupFieldNum) {
    const base = getLastString(fields, baseFieldNum);
    if (base && isHostSwappableUposUrl(base)) return base;
    for (const f of fields) {
      if (f.fieldNumber === backupFieldNum && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
        const s = getLastString([f], backupFieldNum);
        if (s && isHostSwappableUposUrl(s)) return s;
      }
    }
    return null;
  }
  function collectRepeatedMessageFields(fields, fieldNumber) {
    const list = [];
    for (const f of fields) {
      if (f.fieldNumber === fieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes && f.bytes.length > 0) {
        try {
          list.push(decodeFields(f.bytes));
        } catch {
        }
      }
    }
    return list;
  }
  function findSampleUposUrlFromGrpc(payload) {
    if (payload.length === 0) return null;
    try {
      const root = decodeFields(payload);
      const vod = getMergedSingularMessageFields(root, 1);
      if (!vod) return null;
      for (const audioFields of collectRepeatedMessageFields(vod, 6)) {
        const found = findSwappableUrlInProtoFields(audioFields, 2, 3);
        if (found) return found;
      }
      const dolbyFields = getMergedSingularMessageFields(vod, 7);
      if (dolbyFields) {
        for (const dolbyAudio of collectRepeatedMessageFields(dolbyFields, 2)) {
          const found = findSwappableUrlInProtoFields(dolbyAudio, 2, 3);
          if (found) return found;
        }
      }
      const flacFields = getMergedSingularMessageFields(vod, 9);
      if (flacFields) {
        const flacAudio = getMergedSingularMessageFields(flacFields, 2);
        if (flacAudio) {
          const found = findSwappableUrlInProtoFields(flacAudio, 2, 3);
          if (found) return found;
        }
      }
      for (const streamFields of collectRepeatedMessageFields(vod, 5)) {
        const active = resolveActiveStreamOneof(streamFields);
        if (!active) continue;
        if (active.fieldNumber === 2) {
          const found = findSwappableUrlInProtoFields(active.mergedFields, 1, 2);
          if (found) return found;
        } else if (active.fieldNumber === 3) {
          for (const respUrlFields of collectRepeatedMessageFields(active.mergedFields, 1)) {
            const found = findSwappableUrlInProtoFields(respUrlFields, 4, 5);
            if (found) return found;
          }
        } else {
          for (const subDashVideo of collectRepeatedMessageFields(active.mergedFields, 1)) {
            const found = findSwappableUrlInProtoFields(subDashVideo, 1, 2);
            if (found) return found;
          }
        }
      }
    } catch {
      return null;
    }
    return null;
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
  var DEFAULT_CATEGORY_META = {
    label: "跳过片段",
    emoji: "🟢",
    color: 65382
    // 65382
  };
  var CATEGORY_META = {
    sponsor: {
      label: "赞助广告",
      emoji: "🟢",
      color: 65382
      // 65382
    },
    selfpromo: {
      label: "自我推广",
      emoji: "🟡",
      color: 16772608
      // 16772608
    },
    intro: {
      label: "片头",
      emoji: "🩵",
      color: 61695
      // 61695
    },
    outro: {
      label: "片尾",
      emoji: "🔵",
      color: 6333946
      // 6333946
    },
    interaction: {
      label: "三连提醒",
      emoji: "🟣",
      color: 16738047
      // 16738047
    },
    preview: {
      label: "预告回顾",
      emoji: "🔷",
      color: 3718648
      // 3718648
    },
    filler: {
      label: "填充闲聊",
      emoji: "🟪",
      color: 12616956
      // 12616956
    },
    music_offtopic: {
      label: "非音乐部分",
      emoji: "🟠",
      color: 16755200
      // 16755200
    },
    exclusive_access: {
      label: "专属合作",
      emoji: "🟩",
      color: 3462041
      // 3462041
    },
    poi_highlight: {
      label: "精彩看点",
      emoji: "⭐",
      color: 16766720
      // 16766720
    }
  };
  function getCategoryMeta(category) {
    return CATEGORY_META[category] ?? DEFAULT_CATEGORY_META;
  }
  function getCategoryChapterLabel(category) {
    const meta = getCategoryMeta(category);
    return `${meta.emoji} ${meta.label}`;
  }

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
  function notify(title, subtitle, content) {
    try {
      if (typeof $notification === "undefined" || typeof $notification.post !== "function") {
        return false;
      }
      $notification.post(title, subtitle, content);
      return true;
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
  var flm = /* @__PURE__ */ hMap(flt, 9, 0);
  var flrm = /* @__PURE__ */ hMap(flt, 9, 1);
  var fdm = /* @__PURE__ */ hMap(fdt, 5, 0);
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
  var wbits = function(d, p, v) {
    v <<= p & 7;
    var o = p / 8 | 0;
    d[o] |= v;
    d[o + 1] |= v >> 8;
  };
  var wbits16 = function(d, p, v) {
    v <<= p & 7;
    var o = p / 8 | 0;
    d[o] |= v;
    d[o + 1] |= v >> 8;
    d[o + 2] |= v >> 16;
  };
  var hTree = function(d, mb) {
    var t = [];
    for (var i = 0; i < d.length; ++i) {
      if (d[i])
        t.push({ s: i, f: d[i] });
    }
    var s = t.length;
    var t2 = t.slice();
    if (!s)
      return { t: et, l: 0 };
    if (s == 1) {
      var v = new u8(t[0].s + 1);
      v[t[0].s] = 1;
      return { t: v, l: 1 };
    }
    t.sort(function(a, b) {
      return a.f - b.f;
    });
    t.push({ s: -1, f: 25001 });
    var l = t[0], r = t[1], i0 = 0, i1 = 1, i2 = 2;
    t[0] = { s: -1, f: l.f + r.f, l, r };
    while (i1 != s - 1) {
      l = t[t[i0].f < t[i2].f ? i0++ : i2++];
      r = t[i0 != i1 && t[i0].f < t[i2].f ? i0++ : i2++];
      t[i1++] = { s: -1, f: l.f + r.f, l, r };
    }
    var maxSym = t2[0].s;
    for (var i = 1; i < s; ++i) {
      if (t2[i].s > maxSym)
        maxSym = t2[i].s;
    }
    var tr = new u16(maxSym + 1);
    var mbt = ln(t[i1 - 1], tr, 0);
    if (mbt > mb) {
      var i = 0, dt = 0;
      var lft = mbt - mb, cst = 1 << lft;
      t2.sort(function(a, b) {
        return tr[b.s] - tr[a.s] || a.f - b.f;
      });
      for (; i < s; ++i) {
        var i2_1 = t2[i].s;
        if (tr[i2_1] > mb) {
          dt += cst - (1 << mbt - tr[i2_1]);
          tr[i2_1] = mb;
        } else
          break;
      }
      dt >>= lft;
      while (dt > 0) {
        var i2_2 = t2[i].s;
        if (tr[i2_2] < mb)
          dt -= 1 << mb - tr[i2_2]++ - 1;
        else
          ++i;
      }
      for (; i >= 0 && dt; --i) {
        var i2_3 = t2[i].s;
        if (tr[i2_3] == mb) {
          --tr[i2_3];
          ++dt;
        }
      }
      mbt = mb;
    }
    return { t: new u8(tr), l: mbt };
  };
  var ln = function(n, l, d) {
    return n.s == -1 ? Math.max(ln(n.l, l, d + 1), ln(n.r, l, d + 1)) : l[n.s] = d;
  };
  var lc = function(c) {
    var s = c.length;
    while (s && !c[--s])
      ;
    var cl = new u16(++s);
    var cli = 0, cln = c[0], cls = 1;
    var w = function(v) {
      cl[cli++] = v;
    };
    for (var i = 1; i <= s; ++i) {
      if (c[i] == cln && i != s)
        ++cls;
      else {
        if (!cln && cls > 2) {
          for (; cls > 138; cls -= 138)
            w(32754);
          if (cls > 2) {
            w(cls > 10 ? cls - 11 << 5 | 28690 : cls - 3 << 5 | 12305);
            cls = 0;
          }
        } else if (cls > 3) {
          w(cln), --cls;
          for (; cls > 6; cls -= 6)
            w(8304);
          if (cls > 2)
            w(cls - 3 << 5 | 8208), cls = 0;
        }
        while (cls--)
          w(cln);
        cls = 1;
        cln = c[i];
      }
    }
    return { c: cl.subarray(0, cli), n: s };
  };
  var clen = function(cf, cl) {
    var l = 0;
    for (var i = 0; i < cl.length; ++i)
      l += cf[i] * cl[i];
    return l;
  };
  var wfblk = function(out, pos, dat) {
    var s = dat.length;
    var o = shft(pos + 2);
    out[o] = s & 255;
    out[o + 1] = s >> 8;
    out[o + 2] = out[o] ^ 255;
    out[o + 3] = out[o + 1] ^ 255;
    for (var i = 0; i < s; ++i)
      out[o + i + 4] = dat[i];
    return (o + 4 + s) * 8;
  };
  var wblk = function(dat, out, final, syms, lf, df, eb, li, bs, bl, p) {
    wbits(out, p++, final);
    ++lf[256];
    var _a2 = hTree(lf, 15), dlt = _a2.t, mlb = _a2.l;
    var _b2 = hTree(df, 15), ddt = _b2.t, mdb = _b2.l;
    var _c = lc(dlt), lclt = _c.c, nlc = _c.n;
    var _d = lc(ddt), lcdt = _d.c, ndc = _d.n;
    var lcfreq = new u16(19);
    for (var i = 0; i < lclt.length; ++i)
      ++lcfreq[lclt[i] & 31];
    for (var i = 0; i < lcdt.length; ++i)
      ++lcfreq[lcdt[i] & 31];
    var _e = hTree(lcfreq, 7), lct = _e.t, mlcb = _e.l;
    var nlcc = 19;
    for (; nlcc > 4 && !lct[clim[nlcc - 1]]; --nlcc)
      ;
    var flen = bl + 5 << 3;
    var ftlen = clen(lf, flt) + clen(df, fdt) + eb;
    var dtlen = clen(lf, dlt) + clen(df, ddt) + eb + 14 + 3 * nlcc + clen(lcfreq, lct) + 2 * lcfreq[16] + 3 * lcfreq[17] + 7 * lcfreq[18];
    if (bs >= 0 && flen <= ftlen && flen <= dtlen)
      return wfblk(out, p, dat.subarray(bs, bs + bl));
    var lm, ll, dm, dl;
    wbits(out, p, 1 + (dtlen < ftlen)), p += 2;
    if (dtlen < ftlen) {
      lm = hMap(dlt, mlb, 0), ll = dlt, dm = hMap(ddt, mdb, 0), dl = ddt;
      var llm = hMap(lct, mlcb, 0);
      wbits(out, p, nlc - 257);
      wbits(out, p + 5, ndc - 1);
      wbits(out, p + 10, nlcc - 4);
      p += 14;
      for (var i = 0; i < nlcc; ++i)
        wbits(out, p + 3 * i, lct[clim[i]]);
      p += 3 * nlcc;
      var lcts = [lclt, lcdt];
      for (var it = 0; it < 2; ++it) {
        var clct = lcts[it];
        for (var i = 0; i < clct.length; ++i) {
          var len = clct[i] & 31;
          wbits(out, p, llm[len]), p += lct[len];
          if (len > 15)
            wbits(out, p, clct[i] >> 5 & 127), p += clct[i] >> 12;
        }
      }
    } else {
      lm = flm, ll = flt, dm = fdm, dl = fdt;
    }
    for (var i = 0; i < li; ++i) {
      var sym = syms[i];
      if (sym > 255) {
        var len = sym >> 18 & 31;
        wbits16(out, p, lm[len + 257]), p += ll[len + 257];
        if (len > 7)
          wbits(out, p, sym >> 23 & 31), p += fleb[len];
        var dst = sym & 31;
        wbits16(out, p, dm[dst]), p += dl[dst];
        if (dst > 3)
          wbits16(out, p, sym >> 5 & 8191), p += fdeb[dst];
      } else {
        wbits16(out, p, lm[sym]), p += ll[sym];
      }
    }
    wbits16(out, p, lm[256]);
    return p + ll[256];
  };
  var deo = /* @__PURE__ */ new i32([65540, 131080, 131088, 131104, 262176, 1048704, 1048832, 2114560, 2117632]);
  var et = /* @__PURE__ */ new u8(0);
  var dflt = function(dat, lvl, plvl, pre, post, st) {
    var s = st.z || dat.length;
    var o = new u8(pre + s + 5 * (1 + Math.ceil(s / 7e3)) + post);
    var w = o.subarray(pre, o.length - post);
    var lst = st.l;
    var pos = (st.r || 0) & 7;
    if (lvl) {
      if (pos)
        w[0] = st.r >> 3;
      var opt = deo[lvl - 1];
      var n = opt >> 13, c = opt & 8191;
      var msk_1 = (1 << plvl) - 1;
      var prev = st.p || new u16(32768), head = st.h || new u16(msk_1 + 1);
      var bs1_1 = Math.ceil(plvl / 3), bs2_1 = 2 * bs1_1;
      var hsh = function(i2) {
        return (dat[i2] ^ dat[i2 + 1] << bs1_1 ^ dat[i2 + 2] << bs2_1) & msk_1;
      };
      var syms = new i32(25e3);
      var lf = new u16(288), df = new u16(32);
      var lc_1 = 0, eb = 0, i = st.i || 0, li = 0, wi = st.w || 0, bs = 0;
      for (; i + 2 < s; ++i) {
        var hv = hsh(i);
        var imod = i & 32767, pimod = head[hv];
        prev[imod] = pimod;
        head[hv] = imod;
        if (wi <= i) {
          var rem = s - i;
          if ((lc_1 > 7e3 || li > 24576) && (rem > 423 || !lst)) {
            pos = wblk(dat, w, 0, syms, lf, df, eb, li, bs, i - bs, pos);
            li = lc_1 = eb = 0, bs = i;
            for (var j = 0; j < 286; ++j)
              lf[j] = 0;
            for (var j = 0; j < 30; ++j)
              df[j] = 0;
          }
          var l = 2, d = 0, ch_1 = c, dif = imod - pimod & 32767;
          if (rem > 2 && hv == hsh(i - dif)) {
            var maxn = Math.min(n, rem) - 1;
            var maxd = Math.min(32767, i);
            var ml = Math.min(258, rem);
            while (dif <= maxd && --ch_1 && imod != pimod) {
              if (dat[i + l] == dat[i + l - dif]) {
                var nl = 0;
                for (; nl < ml && dat[i + nl] == dat[i + nl - dif]; ++nl)
                  ;
                if (nl > l) {
                  l = nl, d = dif;
                  if (nl > maxn)
                    break;
                  var mmd = Math.min(dif, nl - 2);
                  var md = 0;
                  for (var j = 0; j < mmd; ++j) {
                    var ti = i - dif + j & 32767;
                    var pti = prev[ti];
                    var cd = ti - pti & 32767;
                    if (cd > md)
                      md = cd, pimod = ti;
                  }
                }
              }
              imod = pimod, pimod = prev[imod];
              dif += imod - pimod & 32767;
            }
          }
          if (d) {
            syms[li++] = 268435456 | revfl[l] << 18 | revfd[d];
            var lin = revfl[l] & 31, din = revfd[d] & 31;
            eb += fleb[lin] + fdeb[din];
            ++lf[257 + lin];
            ++df[din];
            wi = i + l;
            ++lc_1;
          } else {
            syms[li++] = dat[i];
            ++lf[dat[i]];
          }
        }
      }
      for (i = Math.max(i, wi); i < s; ++i) {
        syms[li++] = dat[i];
        ++lf[dat[i]];
      }
      pos = wblk(dat, w, lst, syms, lf, df, eb, li, bs, i - bs, pos);
      if (!lst) {
        st.r = pos & 7 | w[pos / 8 | 0] << 3;
        pos -= 7;
        st.h = head, st.p = prev, st.i = i, st.w = wi;
      }
    } else {
      for (var i = st.w || 0; i < s + lst; i += 65535) {
        var e = i + 65535;
        if (e >= s) {
          w[pos / 8 | 0] = lst;
          e = s;
        }
        pos = wfblk(w, pos + 1, dat.subarray(i, e));
      }
      st.i = s;
    }
    return slc(o, 0, pre + shft(pos) + post);
  };
  var crct = /* @__PURE__ */ (function() {
    var t = new Int32Array(256);
    for (var i = 0; i < 256; ++i) {
      var c = i, k = 9;
      while (--k)
        c = (c & 1 && -306674912) ^ c >>> 1;
      t[i] = c;
    }
    return t;
  })();
  var crc = function() {
    var c = -1;
    return {
      p: function(d) {
        var cr = c;
        for (var i = 0; i < d.length; ++i)
          cr = crct[cr & 255 ^ d[i]] ^ cr >>> 8;
        c = cr;
      },
      d: function() {
        return ~c;
      }
    };
  };
  var dopt = function(dat, opt, pre, post, st) {
    if (!st) {
      st = { l: 1 };
      if (opt.dictionary) {
        var dict = opt.dictionary.subarray(-32768);
        var newDat = new u8(dict.length + dat.length);
        newDat.set(dict);
        newDat.set(dat, dict.length);
        dat = newDat;
        st.w = dict.length;
      }
    }
    return dflt(dat, opt.level == null ? 6 : opt.level, opt.mem == null ? st.l ? Math.ceil(Math.max(8, Math.min(13, Math.log(dat.length))) * 1.5) : 20 : 12 + opt.mem, pre, post, st);
  };
  var wbytes = function(d, b, v) {
    for (; v; ++b)
      d[b] = v, v >>>= 8;
  };
  var gzh = function(c, o) {
    var fn = o.filename;
    c[0] = 31, c[1] = 139, c[2] = 8, c[8] = o.level < 2 ? 4 : o.level == 9 ? 2 : 0, c[9] = 3;
    if (o.mtime != 0)
      wbytes(c, 4, Math.floor(new Date(o.mtime || Date.now()) / 1e3));
    if (fn) {
      c[3] = 8;
      for (var i = 0; i <= fn.length; ++i)
        c[i + 10] = fn.charCodeAt(i);
    }
  };
  var gzhl = function(o) {
    return 10 + (o.filename ? o.filename.length + 1 : 0);
  };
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
  function gzipSync(data, opts) {
    if (!opts)
      opts = {};
    var c = crc(), l = data.length;
    c.p(data);
    var d = dopt(data, opts, gzhl(opts), 8), s = d.length;
    return gzh(d, opts), wbytes(d, s - 8, c.d()), wbytes(d, s - 4, l), d;
  }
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
  function wrapGrpcFrame(payload, compressedFlag = 0, trailing = new Uint8Array(0)) {
    const encodedPayload = compressedFlag === 1 ? payload.length > FAST_GZIP_THRESHOLD_BYTES ? gzipSync(payload, { level: 1 }) : gzipSync(payload) : payload;
    const frameLen = encodedPayload.length;
    const out = new Uint8Array(5 + frameLen + trailing.length);
    out[0] = compressedFlag;
    out[1] = frameLen >>> 24 & 255;
    out[2] = frameLen >>> 16 & 255;
    out[3] = frameLen >>> 8 & 255;
    out[4] = frameLen & 255;
    out.set(encodedPayload, 5);
    if (trailing.length > 0) {
      out.set(trailing, 5 + frameLen);
    }
    return out;
  }
  function buildEmptyGrpcFrame(compressedFlag = 0, trailing = new Uint8Array(0)) {
    return wrapGrpcFrame(new Uint8Array(0), compressedFlag, trailing);
  }

  // src/handlers/comment.ts
  var COMMERCIAL_URL_PATTERN = /(?:(?:^|[^a-z0-9.-])b23\.tv\/(?:cm|mall)(?:$|[^a-z0-9_])|(?:^|[^a-z0-9-])(?:(?:cm|gaoneng|mall)\.bilibili\.com|uland\.taobao\.com|u\.jd\.com|pinduoduo\.com)(?:$|[^a-z0-9.-])|ad_cb=)/i;
  var DROP_SUBJECT_TOP_CARD_TYPES = /* @__PURE__ */ new Set([3n, 5n]);
  function hasCommercialUrl(text) {
    return typeof text === "string" && COMMERCIAL_URL_PATTERN.test(text);
  }
  function isCommercialSubjectTopCardGrpc(cardBytes) {
    try {
      const cardFields = decodeFields(cardBytes);
      const typeVal = getLastVarint(cardFields, 1);
      return typeVal !== void 0 && DROP_SUBJECT_TOP_CARD_TYPES.has(typeVal);
    } catch {
      return false;
    }
  }
  function isCommercialUrlMapEntryGrpc(entryBytes) {
    try {
      const entryFields = decodeFields(entryBytes);
      const key = getLastString(entryFields, 1);
      if (hasCommercialUrl(key)) {
        return true;
      }
      const urlMsg = getMergedMessageFields(entryFields, 2);
      if (urlMsg.found && urlMsg.fields.length > 0) {
        const appPkg = getLastBytes(urlMsg.fields, 6);
        if (appPkg && appPkg.length > 0) {
          return true;
        }
        for (const f of urlMsg.fields) {
          if (f.wireType === WIRE_TYPE_BYTES && f.bytes && f.bytes.length > 0) {
            const decoded = decodeUtf8(f.bytes);
            if (hasCommercialUrl(decoded)) {
              return true;
            }
          }
        }
      }
      return false;
    } catch {
      return false;
    }
  }
  function isCommercialTopReplyGrpc(replyBytes) {
    try {
      const replyFields = decodeFields(replyBytes);
      const content = getMergedMessageFields(replyFields, 12);
      if (!content.found || content.fields.length === 0) {
        return false;
      }
      const message = getLastString(content.fields, 1);
      if (hasCommercialUrl(message)) {
        return true;
      }
      for (const f of content.fields) {
        if (f.fieldNumber === 5 && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
          if (isCommercialUrlMapEntryGrpc(f.bytes)) {
            return true;
          }
        }
      }
      return false;
    } catch {
      return false;
    }
  }
  function handleReplyMainListGrpc(payload) {
    let fields = decodeFields(payload);
    let changed = false;
    const removed = removeFields(fields, [11, 27]);
    if (removed.removed > 0) {
      fields = removed.fields;
      changed = true;
    }
    const topCardsRes = filterFields(fields, 28, (cardField) => {
      if (cardField.wireType !== WIRE_TYPE_BYTES || !cardField.bytes) return true;
      return !isCommercialSubjectTopCardGrpc(cardField.bytes);
    });
    if (topCardsRes.removed > 0) {
      fields = topCardsRes.fields;
      changed = true;
    }
    const topRepliesRes = filterFields(fields, 14, (replyField) => {
      if (replyField.wireType !== WIRE_TYPE_BYTES || !replyField.bytes) return true;
      return !isCommercialTopReplyGrpc(replyField.bytes);
    });
    if (topRepliesRes.removed > 0) {
      fields = topRepliesRes.fields;
      changed = true;
    }
    return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
  }

  // src/handlers/feed.ts
  var DYNAMIC_TYPE_AD = 15n;
  function isPopularAdCard(cardBytes) {
    try {
      const cardFields = decodeFields(cardBytes);
      if (hasField(cardFields, 11)) {
        return true;
      }
      const cover = getMergedMessageFields(cardFields, 1);
      if (cover.found && cover.fields.length > 0) {
        const base = getMergedMessageFields(cover.fields, 1);
        if (base.found && hasNonEmptyMessageField(base.fields, 12)) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }
  function handlePopularGrpc(payload) {
    const fields = decodeFields(payload);
    const res = filterFields(fields, 1, (field) => {
      if (field.wireType !== WIRE_TYPE_BYTES || !field.bytes) return true;
      return !isPopularAdCard(field.bytes);
    });
    if (res.removed === 0) {
      return { payload, changed: false };
    }
    return { payload: encodeFields(res.fields), changed: true };
  }
  function isDynamicAdItem(itemBytes) {
    try {
      const itemFields = decodeFields(itemBytes);
      return getLastVarint(itemFields, 1) === DYNAMIC_TYPE_AD;
    } catch {
      return false;
    }
  }
  function handleDynamicGrpc(payload) {
    const fields = decodeFields(payload);
    const res = mapNestedMessageFields(fields, 1, (dynListFields) => {
      const filtered = filterFields(dynListFields, 1, (itemField) => {
        if (itemField.wireType !== WIRE_TYPE_BYTES || !itemField.bytes) return true;
        return !isDynamicAdItem(itemField.bytes);
      });
      return { fields: filtered.fields, changed: filtered.removed > 0 };
    });
    if (!res.changed) {
      return { payload, changed: false };
    }
    return { payload: encodeFields(res.fields), changed: true };
  }

  // src/handlers/player.ts
  var VIEWUNITE_MODULE_UGC_HEADLINE = 3n;
  var VIEWUNITE_DROP_MODULE_TYPES = /* @__PURE__ */ new Set([18n, 29n, 37n, 55n, 63n]);
  var VIEWUNITE_MODULE_RELATED_RECOMMEND = 28n;
  var VIEWUNITE_DROP_RELATE_CARD_TYPES = /* @__PURE__ */ new Set([4n, 5n, 6n, 11n]);
  var LEGACY_VIEW_DROP_FIELDS = /* @__PURE__ */ new Set([23, 30, 31, 41, 50]);
  function buildEmptyPlayerOverlayPayload() {
    return new Uint8Array(0);
  }
  function shouldDropRelateCard(cardFields) {
    const cardType = getLastVarint(cardFields, 1);
    if (cardType !== void 0 && VIEWUNITE_DROP_RELATE_CARD_TYPES.has(cardType)) {
      return true;
    }
    if (hasNonEmptyMessageField(cardFields, 11)) {
      return true;
    }
    try {
      const basicInfo = getMergedMessageFields(cardFields, 12);
      if (basicInfo.found) {
        const uniqueId = getLastBytes(basicInfo.fields, 6);
        if (uniqueId && uniqueId.length > 0) {
          return true;
        }
      }
    } catch {
    }
    return false;
  }
  function shouldDropRelateCardBytes(bytes) {
    try {
      return shouldDropRelateCard(decodeFields(bytes));
    } catch {
      return false;
    }
  }
  function transformViewUniteModule(moduleFields) {
    const moduleType = getLastVarint(moduleFields, 1);
    if (moduleType !== void 0 && VIEWUNITE_DROP_MODULE_TYPES.has(moduleType)) {
      return null;
    }
    if (moduleType === VIEWUNITE_MODULE_UGC_HEADLINE) {
      return mapNestedMessageFields(moduleFields, 5, (headlineFields) => {
        const removed = removeFields(headlineFields, [1]);
        return { fields: removed.fields, changed: removed.removed > 0 };
      });
    }
    if (moduleType === VIEWUNITE_MODULE_RELATED_RECOMMEND) {
      const relatesRes = mapNestedMessageFields(moduleFields, 22, (relatesFields) => {
        const filtered = filterFields(relatesFields, 1, (cardField) => {
          if (cardField.wireType !== WIRE_TYPE_BYTES || !cardField.bytes) return true;
          return !shouldDropRelateCardBytes(cardField.bytes);
        });
        return { fields: filtered.fields, changed: filtered.removed > 0 };
      });
      return relatesRes;
    }
    return { fields: moduleFields, changed: false };
  }
  function handleViewUniteViewGrpc(payload) {
    let fields = decodeFields(payload);
    let changed = false;
    const cmRemoved = removeFields(fields, [7]);
    if (cmRemoved.removed > 0) {
      fields = cmRemoved.fields;
      changed = true;
    }
    const reqUserRes = mapNestedMessageFields(fields, 3, (reqUserFields) => {
      const res = removeFields(reqUserFields, [7]);
      return { fields: res.fields, changed: res.removed > 0 };
    });
    if (reqUserRes.changed) {
      fields = reqUserRes.fields;
      changed = true;
    }
    const tabRes = mapNestedMessageFields(fields, 5, (tabFields) => {
      return mapNestedMessageFields(tabFields, 1, (tabModuleFields) => {
        return mapNestedMessageFields(tabModuleFields, 2, (introFields) => {
          return mapNestedMessageFields(introFields, 2, transformViewUniteModule);
        });
      });
    });
    if (tabRes.changed) {
      fields = tabRes.fields;
      changed = true;
    }
    return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
  }
  var RELATE_CARD_ALLOWED_EXTRA_FIELDS = {
    4: /* @__PURE__ */ new Set([5, 11, 12]),
    // GAME -> field 5 (game), 11 (cm_stock), 12 (basic_info)
    5: /* @__PURE__ */ new Set([6, 11, 12]),
    // CM_TYPE -> field 6 (cm), 11 (cm_stock), 12 (basic_info)
    6: /* @__PURE__ */ new Set([7, 11, 12]),
    // LIVE -> field 7 (live), 11 (cm_stock), 12 (basic_info)
    11: /* @__PURE__ */ new Set([14, 11, 12])
    // COURSE -> field 14 (course), 11 (cm_stock), 12 (basic_info)
  };
  function isLikelyFlatViewUniteModule(itemFields, typeVal) {
    if (typeVal === void 0) return false;
    if (VIEWUNITE_DROP_MODULE_TYPES.has(typeVal) || typeVal === VIEWUNITE_MODULE_RELATED_RECOMMEND || typeVal === VIEWUNITE_MODULE_UGC_HEADLINE) {
      return true;
    }
    if (itemFields.some(
      (f) => f.fieldNumber === 2 && f.wireType === WIRE_TYPE_VARINT || f.fieldNumber >= 15
    )) {
      return true;
    }
    const allowedFields = RELATE_CARD_ALLOWED_EXTRA_FIELDS[Number(typeVal)];
    if (allowedFields) {
      const hasNonRelateCardField = itemFields.some(
        (f) => f.fieldNumber !== 1 && !allowedFields.has(f.fieldNumber)
      );
      if (hasNonRelateCardField) {
        return true;
      }
    }
    return false;
  }
  function handleViewUniteAIRelateAsyncGrpc(payload) {
    let fields = decodeFields(payload);
    let changed = false;
    const cmRemoved = removeFields(fields, [1]);
    if (cmRemoved.removed > 0) {
      fields = cmRemoved.fields;
      changed = true;
    }
    const listRes = mapNestedMessageFields(fields, 2, (itemFields) => {
      const hasNestedAsyncModules = itemFields.some(
        (f) => f.fieldNumber === 1 && f.wireType === WIRE_TYPE_BYTES && f.bytes !== void 0
      );
      if (hasNestedAsyncModules) {
        return mapNestedMessageFields(itemFields, 1, transformViewUniteModule);
      }
      const typeVal = getLastVarint(itemFields, 1);
      if (isLikelyFlatViewUniteModule(itemFields, typeVal)) {
        return transformViewUniteModule(itemFields);
      }
      if (shouldDropRelateCard(itemFields)) {
        return null;
      }
      return { fields: itemFields, changed: false };
    });
    if (listRes.changed) {
      fields = listRes.fields;
      changed = true;
    }
    return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
  }
  function handleViewUniteRelatesFeedGrpc(payload) {
    const fields = decodeFields(payload);
    const filtered = filterFields(fields, 1, (cardField) => {
      if (cardField.wireType !== WIRE_TYPE_BYTES || !cardField.bytes) return true;
      return !shouldDropRelateCardBytes(cardField.bytes);
    });
    if (filtered.removed === 0) {
      return { payload, changed: false };
    }
    return { payload: encodeFields(filtered.fields), changed: true };
  }
  function isLegacyAdRelate(relateBytes) {
    try {
      const relateFields = decodeFields(relateBytes);
      return hasNonEmptyMessageField(relateFields, 28);
    } catch {
      return false;
    }
  }
  function handleLegacyViewGrpc(payload) {
    let fields = decodeFields(payload);
    let changed = false;
    const removed = removeFields(fields, LEGACY_VIEW_DROP_FIELDS);
    if (removed.removed > 0) {
      fields = removed.fields;
      changed = true;
    }
    const relatesFiltered = filterFields(fields, 10, (relateField) => {
      if (relateField.wireType !== WIRE_TYPE_BYTES || !relateField.bytes) return true;
      return !isLegacyAdRelate(relateField.bytes);
    });
    if (relatesFiltered.removed > 0) {
      fields = relatesFiltered.fields;
      changed = true;
    }
    return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
  }
  function handleLegacyRelatesFeedGrpc(payload) {
    const fields = decodeFields(payload);
    const relatesFiltered = filterFields(fields, 1, (relateField) => {
      if (relateField.wireType !== WIRE_TYPE_BYTES || !relateField.bytes) return true;
      return !isLegacyAdRelate(relateField.bytes);
    });
    if (relatesFiltered.removed === 0) {
      return { payload, changed: false };
    }
    return { payload: encodeFields(relatesFiltered.fields), changed: true };
  }
  function handlePlayViewUniteGrpc(payload) {
    const fields = decodeFields(payload);
    const res = mapNestedMessageFields(fields, 9, (viewInfoFields) => {
      const removed = removeFields(viewInfoFields, [2]);
      return { fields: removed.fields, changed: removed.removed > 0 };
    });
    return res.changed ? { payload: encodeFields(res.fields), changed: true } : { payload, changed: false };
  }
  var COMMERCIAL_COMMAND_DM_TAGS = /* @__PURE__ */ new Set([
    "#MALL#",
    "#GOODS#",
    "#SHOP#",
    "#AD#",
    "#CM#",
    "#PROMO#"
  ]);
  var COMMERCIAL_URL_HOST_SUFFIXES = [
    "jd.com",
    "3.cn",
    "tb.cn",
    "taobao.com",
    "tmall.com",
    "pinduoduo.com",
    "yangkeduo.com",
    "vip.com",
    "suning.com",
    "ad.bilibili.com",
    "cm.bilibili.com",
    "mall.bilibili.com",
    "show.bilibili.com"
  ];
  var COMMERCIAL_APP_SCHEME_ANCHORED_PATTERN = /^(?:(?:tbopen|openapp\.jdmobile|pinduoduo|vipshop|suning|tmall|taobao):\/\/|bilibili:\/\/(?:mall|cm|ad|goods|vip\/buy)(?:[/?#]|$))/i;
  var SINGLE_URI_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
  var URI_SCHEME_REGEX = /(https?|tbopen|openapp\.jdmobile|pinduoduo|vipshop|suning|tmall|taobao|bilibili):\/\//gi;
  var COMMERCIAL_BARE_TEXT_PATTERN = /(?:(?:^|[^a-z0-9.-])(?:mall\.bilibili\.com|cm\.bilibili\.com|ad\.bilibili\.com|show\.bilibili\.com|taobao\.com|tmall\.com|jd\.com|3\.cn|tb\.cn|pinduoduo\.com|yangkeduo\.com|vip\.com|suning\.com)(?:$|[^a-z0-9.-])|(?:^|[^a-z0-9.-])b23\.tv\/cm(?:[/?#-]|$)|"is_ad"\s*:\s*true|"ad_extra"|"goods_id"|"ad_id"|"creative_id"|"app_package_name")/i;
  var STRUCTURED_COMMERCIAL_EXTRA_KEYS = [
    "ad_id",
    "creative_id",
    "goods_id",
    "ad_extra",
    "app_package_name"
  ];
  var EXTRA_URL_KEYS = ["url", "link", "jump_url", "target_url"];
  function hostMatchesSuffix(host, suffix) {
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  function isCommercialHttpUrl(rawUrl) {
    const match = /^https?:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(rawUrl);
    if (!match) return false;
    let authority = match[1].toLowerCase();
    const atIdx = authority.lastIndexOf("@");
    if (atIdx !== -1) {
      authority = authority.slice(atIdx + 1);
    }
    const colonIdx = authority.indexOf(":");
    const host = (colonIdx !== -1 ? authority.slice(0, colonIdx) : authority).replace(/\.+$/, "");
    if (!host) return false;
    const pathname = (match[2] ?? "").toLowerCase();
    for (const suffix of COMMERCIAL_URL_HOST_SUFFIXES) {
      if (hostMatchesSuffix(host, suffix)) {
        return true;
      }
    }
    if (host === "b23.tv" && /^\/cm(?:[/?#-]|$)/i.test(pathname)) {
      return true;
    }
    return false;
  }
  function isCommercialAppSchemeUri(uri) {
    return COMMERCIAL_APP_SCHEME_ANCHORED_PATTERN.test(uri);
  }
  function classifySingleUriValue(rawValue) {
    const trimmed = rawValue.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      return "not_single_uri";
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return isCommercialHttpUrl(trimmed) ? "commercial" : "safe";
    }
    if (isCommercialAppSchemeUri(trimmed)) {
      return "commercial";
    }
    if (SINGLE_URI_SCHEME_PATTERN.test(trimmed)) {
      return "safe";
    }
    return "not_single_uri";
  }
  function isUriStopChar(ch) {
    if (ch <= 32 || ch === 160 || ch === 12288) return true;
    if (ch === 34 || ch === 39 || ch === 60 || ch === 62) return true;
    return ch === 65292 || // ，
    ch === 12290 || // 。
    ch === 65307 || // ；
    ch === 65306 || // ：
    ch === 65281 || // ！
    ch === 65311 || // ？
    ch === 12300 || // 「
    ch === 12301 || // 」
    ch === 12302 || // 『
    ch === 12303 || // 』
    ch === 65288 || // （
    ch === 65289 || // ）
    ch === 12304 || // 【
    ch === 12305;
  }
  function isAsciiAlphaNum(ch) {
    return ch >= 48 && ch <= 57 || // 0-9
    ch >= 65 && ch <= 90 || // A-Z
    ch >= 97 && ch <= 122;
  }
  function isAppSchemePrefixDisallowed(ch) {
    return isAsciiAlphaNum(ch) || ch === 95 || ch === 46 || ch === 45;
  }
  function extractUriSpans(text) {
    if (!text) return [];
    const spans = [];
    URI_SCHEME_REGEX.lastIndex = 0;
    let match;
    while ((match = URI_SCHEME_REGEX.exec(text)) !== null) {
      const scheme = match[1];
      const schemePrefix = match[0];
      const start = match.index;
      const isHttp = /^https?$/i.test(scheme);
      if (start > 0) {
        const prevCh = text.charCodeAt(start - 1);
        if (isHttp ? isAsciiAlphaNum(prevCh) : isAppSchemePrefixDisallowed(prevCh)) {
          URI_SCHEME_REGEX.lastIndex = start + schemePrefix.length;
          continue;
        }
      }
      let i = start + schemePrefix.length;
      let parenDepth = 0;
      let bracketDepth = 0;
      let braceDepth = 0;
      while (i < text.length) {
        const ch = text.charCodeAt(i);
        if (isUriStopChar(ch)) break;
        if (ch === 40) {
          parenDepth++;
        } else if (ch === 41) {
          if (parenDepth === 0) break;
          parenDepth--;
        } else if (ch === 91) {
          bracketDepth++;
        } else if (ch === 93) {
          if (bracketDepth === 0) break;
          bracketDepth--;
        } else if (ch === 123) {
          braceDepth++;
        } else if (ch === 125) {
          if (braceDepth === 0) break;
          braceDepth--;
        }
        i++;
      }
      let end = i;
      while (end > start + schemePrefix.length) {
        const ch = text.charCodeAt(end - 1);
        if (ch === 46 || ch === 44 || ch === 59 || ch === 58 || ch === 33 || ch === 63) {
          end--;
        } else {
          break;
        }
      }
      const token = text.slice(start, end);
      if (token.length > schemePrefix.length) {
        spans.push({
          start,
          end,
          token,
          isHttp
        });
      }
      URI_SCHEME_REGEX.lastIndex = Math.max(end, start + schemePrefix.length);
    }
    return spans;
  }
  function containsCommercialUrl(text) {
    if (!text) return false;
    const spans = extractUriSpans(text);
    for (const span of spans) {
      if (span.isHttp) {
        if (isCommercialHttpUrl(span.token)) {
          return true;
        }
      } else if (isCommercialAppSchemeUri(span.token)) {
        return true;
      }
    }
    return false;
  }
  function stripHttpUrls(text) {
    if (!text) return "";
    const spans = extractUriSpans(text);
    if (spans.length === 0) return text;
    let out = "";
    let cursor = 0;
    for (const span of spans) {
      if (!span.isHttp) continue;
      out += text.slice(cursor, span.start) + " ";
      cursor = span.end;
    }
    if (cursor === 0) return text;
    out += text.slice(cursor);
    return out;
  }
  function hasNonEmptyValue(val) {
    if (val === null || val === void 0 || val === false || val === 0) return false;
    if (typeof val === "string") return val.trim().length > 0;
    if (Array.isArray(val)) return val.length > 0;
    if (typeof val === "object") return Object.keys(val).length > 0;
    return true;
  }
  function collectExtraStringValues(value, out, depth = 0, skipTopLevelKeys) {
    if (depth > 4 || value === null || value === void 0) return;
    if (typeof value === "string") {
      if (value.trim().length > 0) out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collectExtraStringValues(item, out, depth + 1);
      }
      return;
    }
    if (typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (depth === 0 && skipTopLevelKeys?.has(k)) continue;
        collectExtraStringValues(v, out, depth + 1);
      }
    }
  }
  function isCommercialCommandDm(bytes) {
    try {
      const fields = decodeFields(bytes);
      const command = (getLastString(fields, 4) ?? "").trim().toUpperCase();
      if (command === "#VOTE#" || command === "#ATTENTION#" || command === "#UP#" || command === "#GRADE#") {
        return false;
      }
      if (command && COMMERCIAL_COMMAND_DM_TAGS.has(command)) {
        return true;
      }
      const content = getLastString(fields, 5) ?? "";
      const extra = getLastString(fields, 9) ?? "";
      if (containsCommercialUrl(content)) {
        return true;
      }
      const trimmedExtra = extra.trim();
      if (trimmedExtra.startsWith("{") && trimmedExtra.endsWith("}")) {
        try {
          const parsed = JSON.parse(trimmedExtra);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const obj = parsed;
            if (obj.is_ad === true) {
              return true;
            }
            for (const key of STRUCTURED_COMMERCIAL_EXTRA_KEYS) {
              if (hasNonEmptyValue(obj[key])) {
                return true;
              }
            }
            const classifiedSafeUrlKeys = /* @__PURE__ */ new Set();
            for (const urlKey of EXTRA_URL_KEYS) {
              const urlVal = obj[urlKey];
              if (typeof urlVal !== "string") continue;
              const verdict = classifySingleUriValue(urlVal);
              if (verdict === "commercial") {
                return true;
              }
              if (verdict === "safe") {
                classifiedSafeUrlKeys.add(urlKey);
              } else if (containsCommercialUrl(urlVal)) {
                return true;
              }
            }
            const extraStrings = [];
            collectExtraStringValues(obj, extraStrings, 0, classifiedSafeUrlKeys);
            for (const s of extraStrings) {
              if (containsCommercialUrl(s)) {
                return true;
              }
            }
            if (obj.is_ad === false) {
              return false;
            }
            if (COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(content))) {
              return true;
            }
            for (const s of extraStrings) {
              if (COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(s))) {
                return true;
              }
            }
            return false;
          }
        } catch {
        }
      }
      if (containsCommercialUrl(extra)) {
        return true;
      }
      return COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(extra)) || COMMERCIAL_BARE_TEXT_PATTERN.test(stripHttpUrls(content));
    } catch {
      return false;
    }
  }
  function handleDmViewGrpc(payload) {
    let fields = decodeFields(payload);
    let changed = false;
    const removed = removeFields(fields, [18, 25]);
    if (removed.removed > 0) {
      fields = removed.fields;
      changed = true;
    }
    const cmdRes = mapNestedMessageFields(fields, 22, (cmdFields) => {
      const filtered = filterFields(cmdFields, 1, (f) => {
        if (f.wireType !== WIRE_TYPE_BYTES || !f.bytes) return true;
        return !isCommercialCommandDm(f.bytes);
      });
      return { fields: filtered.fields, changed: filtered.removed > 0 };
    });
    if (cmdRes.changed) {
      fields = cmdRes.fields;
      changed = true;
    }
    return changed ? { payload: encodeFields(fields), changed: true } : { payload, changed: false };
  }

  // src/handlers/splash.ts
  function buildEmptySplashPayload() {
    return new Uint8Array(0);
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
  var BSB_DM_RESPONSE_TIMEOUT_MS = 2e3;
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

  // src/sponsorblock/injector.ts
  function formatTimestamp(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor(total % 3600 / 60);
    const secs = total % 60;
    const pad2 = (n) => n < 10 ? `0${n}` : `${n}`;
    if (hrs > 0) {
      return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
    }
    return `${pad2(mins)}:${pad2(secs)}`;
  }
  function decodeVideoPoint(bytes) {
    try {
      const fields = decodeFields(bytes);
      const type = Number(getLastVarint(fields, 1) ?? 2n);
      const from = Number(getLastVarint(fields, 2) ?? 0n);
      const to = Number(getLastVarint(fields, 3) ?? 0n);
      const content = getLastString(fields, 4) ?? "";
      const cover = getLastString(fields, 5) ?? "";
      const extraFields = fields.filter((f) => f.fieldNumber > 5);
      return { type, from, to, content, cover, extraFields };
    } catch {
      return null;
    }
  }
  function encodeVideoPoint(point) {
    const fields = [
      // WireType 0 (varint) for type (int32), from (int64), to (int64)
      makeVarintField(1, point.type),
      makeVarintField(2, Math.max(0, Math.floor(point.from))),
      makeVarintField(3, Math.max(0, Math.floor(point.to))),
      makeStringField(4, point.content),
      makeStringField(5, point.cover)
    ];
    if (point.extraFields && point.extraFields.length > 0) {
      fields.push(...point.extraFields);
    }
    return fields;
  }
  function resolveMaxVideoDuration(segments, explicitDuration) {
    if (explicitDuration !== void 0 && Number.isFinite(explicitDuration) && explicitDuration > 0) {
      return explicitDuration;
    }
    let maxDuration = 0;
    for (const seg of segments) {
      if (seg.videoDuration !== void 0 && Number.isFinite(seg.videoDuration) && seg.videoDuration > maxDuration) {
        maxDuration = seg.videoDuration;
      }
    }
    return maxDuration > 0 ? maxDuration : void 0;
  }
  function normalizeSponsorBlockPoints(segments, durationSec) {
    const rawPoints = [];
    for (const seg of segments) {
      if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) {
        continue;
      }
      const start = Math.max(0, seg.start);
      let end = seg.end;
      if (durationSec >= 1) {
        end = Math.min(durationSec, end);
      }
      if (end - start < 1) {
        continue;
      }
      const from = Math.max(0, Math.floor(start));
      let to = Math.max(from + 1, Math.ceil(end));
      if (durationSec >= 1) {
        to = Math.min(durationSec, to);
      }
      if (to <= from) {
        continue;
      }
      rawPoints.push({
        type: 2,
        from,
        to,
        content: getCategoryChapterLabel(seg.category),
        cover: "",
        category: seg.category
      });
    }
    rawPoints.sort((a, b) => a.from - b.from || a.to - b.to);
    const merged = [];
    for (const pt of rawPoints) {
      const prev = merged[merged.length - 1];
      if (!prev) {
        merged.push({ ...pt });
        continue;
      }
      if (pt.category === prev.category && pt.from <= prev.to) {
        if (pt.to > prev.to) {
          prev.to = pt.to;
        }
        continue;
      }
      if (pt.from >= prev.to) {
        merged.push({ ...pt });
        continue;
      }
      const alignedFrom = prev.to;
      if (pt.to > alignedFrom) {
        merged.push({ ...pt, from: alignedFrom });
      }
    }
    return merged.map(({ category: _category, ...point }) => point);
  }
  function mergeVideoPoints(existingPoints, segments, videoDuration) {
    const resolvedDuration = resolveMaxVideoDuration(segments, videoDuration);
    const durationSec = resolvedDuration !== void 0 ? Math.floor(resolvedDuration) : 0;
    const sbPoints = normalizeSponsorBlockPoints(segments, durationSec);
    if (sbPoints.length === 0) {
      return existingPoints.map((p) => ({ ...p }));
    }
    if (existingPoints.length === 0) {
      const continuous = [];
      let cursor = 0;
      for (const sb of sbPoints) {
        if (sb.from > cursor) {
          continuous.push({
            type: 2,
            from: cursor,
            to: sb.from,
            content: "正片",
            cover: ""
          });
        }
        const effectiveFrom = Math.max(cursor, sb.from);
        if (sb.to > effectiveFrom) {
          continuous.push({ ...sb, from: effectiveFrom });
          cursor = sb.to;
        }
      }
      if (durationSec > cursor) {
        continuous.push({
          type: 2,
          from: cursor,
          to: durationSec,
          content: "正片",
          cover: ""
        });
      }
      return continuous;
    }
    let remaining = existingPoints.map((p) => ({ ...p }));
    for (const sb of sbPoints) {
      const nextRemaining = [];
      for (const cur of remaining) {
        if (cur.to <= sb.from || cur.from >= sb.to) {
          nextRemaining.push(cur);
        } else {
          if (cur.from < sb.from) {
            nextRemaining.push({ ...cur, to: sb.from });
          }
          if (cur.to > sb.to) {
            nextRemaining.push({ ...cur, from: sb.to });
          }
        }
      }
      remaining = nextRemaining;
    }
    const combined = [...remaining, ...sbPoints].filter((p) => p.to > p.from);
    combined.sort((a, b) => a.from - b.from || a.to - b.to);
    return combined;
  }
  function replaceVideoPointList(containerFields, pointsFieldNumber, permanentFieldNumber, segments, videoDuration) {
    const resolvedDuration = resolveMaxVideoDuration(segments, videoDuration);
    const durationSec = resolvedDuration !== void 0 ? Math.floor(resolvedDuration) : 0;
    if (normalizeSponsorBlockPoints(segments, durationSec).length === 0) {
      return { fields: [...containerFields], changed: false };
    }
    const existing = [];
    for (const f of containerFields) {
      if (f.fieldNumber === pointsFieldNumber && f.wireType === WIRE_TYPE_BYTES && f.bytes) {
        const parsed = decodeVideoPoint(f.bytes);
        if (parsed && parsed.to > parsed.from) {
          existing.push(parsed);
        }
      }
    }
    const merged = mergeVideoPoints(existing, segments, videoDuration);
    const withoutOldPoints = removeFields(containerFields, [pointsFieldNumber]).fields;
    const withNewPoints = [
      ...withoutOldPoints,
      ...merged.map((pt) => makeMessageField(pointsFieldNumber, encodeVideoPoint(pt)))
    ];
    return {
      fields: setOrReplaceField(withNewPoints, permanentFieldNumber, makeVarintField(permanentFieldNumber, 1)),
      changed: true
    };
  }
  function injectViewUniteViewProgress(payload, segments, videoDuration) {
    if (segments.length === 0) {
      return { payload, changed: false };
    }
    const rootFields = decodeFields(payload);
    const videoGuideFields = getMergedMessageFields(rootFields, 1).fields;
    const videoPointFields = getMergedMessageFields(videoGuideFields, 2).fields;
    const updatedVideoPoint = replaceVideoPointList(videoPointFields, 1, 3, segments, videoDuration);
    if (!updatedVideoPoint.changed) {
      return { payload, changed: false };
    }
    const updatedVideoGuide = setOrReplaceField(
      videoGuideFields,
      2,
      makeMessageField(2, updatedVideoPoint.fields)
    );
    const updatedRoot = setOrReplaceField(
      rootFields,
      1,
      makeMessageField(1, updatedVideoGuide)
    );
    return { payload: encodeFields(updatedRoot), changed: true };
  }
  function injectLegacyViewProgress(payload, segments, videoDuration) {
    if (segments.length === 0) {
      return { payload, changed: false };
    }
    const rootFields = decodeFields(payload);
    const updatedRoot = replaceVideoPointList(rootFields, 4, 6, segments, videoDuration);
    if (!updatedRoot.changed) {
      return { payload, changed: false };
    }
    return { payload: encodeFields(updatedRoot.fields), changed: true };
  }
  var SEGMENT_WINDOW_MS = 36e4;
  var REMINDER_INTERVAL_MS = 6e3;
  var REMINDER_END_GUARD_MS = 3e3;
  var RETURN_END_MARGIN_MS = 1e3;
  var MAX_REMINDERS_PER_SEGMENT = 3;
  var AIRBORNE_DANMAKU_ATTR = 1048576;
  var AIRBORNE_DANMAKU_FONTSIZE = 36;
  var AIRBORNE_DANMAKU_MID_HASH = "b5b00000";
  var FORWARD_DANMAKU_ID_BASE = 900000000000000000n;
  var RETURN_DANMAKU_ID_BASE = 910000000000000000n;
  function skipVarintFast(buf, offset, end) {
    let pos = offset;
    let count = 0;
    while (pos < end) {
      const byte = buf[pos];
      pos += 1;
      count += 1;
      if ((byte & 128) === 0) {
        return pos;
      }
      if (count >= 10) {
        throw new Error("Protobuf varint exceeds 10 bytes");
      }
    }
    throw new Error("Truncated protobuf varint");
  }
  function readSmallVarint(buf, offset, end) {
    let result = 0;
    let shift = 0;
    let pos = offset;
    while (pos < end) {
      const byte = buf[pos];
      pos += 1;
      if (shift < 28) {
        result |= (byte & 127) << shift;
        if ((byte & 128) === 0) {
          return { value: result >>> 0, nextOffset: pos };
        }
        shift += 7;
      } else {
        const full = readVarint(buf, offset);
        return { value: Number(full.value), nextOffset: full.nextOffset };
      }
    }
    throw new Error("Truncated protobuf varint");
  }
  function compileTargetIds(targetIds) {
    const compiled = [];
    for (const idStr of targetIds) {
      try {
        const idBigInt = BigInt(idStr);
        const varintArr = [];
        writeVarint(idBigInt, varintArr);
        compiled.push({
          idStr,
          idBigInt,
          strBytes: encodeUtf8(idStr),
          varintBytes: new Uint8Array(varintArr)
        });
      } catch {
        compiled.push({
          idStr,
          idBigInt: -1n,
          strBytes: encodeUtf8(idStr),
          varintBytes: new Uint8Array(0)
        });
      }
    }
    return compiled;
  }
  function sliceEqualsBytes(buf, start, end, target) {
    if (end - start !== target.length) return false;
    for (let i = 0; i < target.length; i += 1) {
      if (buf[start + i] !== target[i]) return false;
    }
    return true;
  }
  function scanDanmakuElemSlice(buf, start, end, compiledTargets, foundIds, needOid) {
    let offset = start;
    let elemOid = null;
    let lastIdVarintStart = -1;
    let lastIdVarintEnd = -1;
    let lastIdStrStart = -1;
    let lastIdStrEnd = -1;
    const checkIds = compiledTargets.length > 0;
    while (offset < end) {
      const tagRes = readSmallVarint(buf, offset, end);
      offset = tagRes.nextOffset;
      const wireType = tagRes.value & 7;
      const fieldNumber = tagRes.value >>> 3;
      if (fieldNumber <= 0) {
        return elemOid;
      }
      if (wireType === WIRE_TYPE_VARINT) {
        if (fieldNumber === 1 && checkIds) {
          const vStart = offset;
          offset = skipVarintFast(buf, offset, end);
          lastIdVarintStart = vStart;
          lastIdVarintEnd = offset;
        } else if (fieldNumber === 26 && needOid) {
          const oidRes = readVarint(buf, offset);
          offset = oidRes.nextOffset;
          if (offset > end) return elemOid;
          if (oidRes.value > 0n) {
            elemOid = oidRes.value.toString();
          }
        } else {
          offset = skipVarintFast(buf, offset, end);
        }
      } else if (wireType === WIRE_TYPE_FIXED64) {
        offset += 8;
        if (offset > end) return elemOid;
      } else if (wireType === WIRE_TYPE_BYTES) {
        const lenRes = readSmallVarint(buf, offset, end);
        offset = lenRes.nextOffset;
        const len = lenRes.value;
        if (len < 0 || offset + len > end) return elemOid;
        if (fieldNumber === 12 && checkIds && len > 0 && len <= 32) {
          lastIdStrStart = offset;
          lastIdStrEnd = offset + len;
        }
        offset += len;
      } else if (wireType === WIRE_TYPE_FIXED32) {
        offset += 4;
        if (offset > end) return elemOid;
      } else {
        return elemOid;
      }
    }
    if (checkIds) {
      if (lastIdVarintStart !== -1) {
        for (const target of compiledTargets) {
          if (target.varintBytes.length > 0 && sliceEqualsBytes(buf, lastIdVarintStart, lastIdVarintEnd, target.varintBytes)) {
            foundIds.add(target.idStr);
          }
        }
      }
      if (lastIdStrStart !== -1) {
        for (const target of compiledTargets) {
          if (sliceEqualsBytes(buf, lastIdStrStart, lastIdStrEnd, target.strBytes)) {
            foundIds.add(target.idStr);
          }
        }
      }
    }
    return elemOid;
  }
  function scanDmSegMobileWire(payload, targetIds = /* @__PURE__ */ new Set(), findFirstOid = false) {
    const existingTargetIds = /* @__PURE__ */ new Set();
    const compiledTargets = compileTargetIds(targetIds);
    let firstOid = null;
    let lastElemEndOffset = -1;
    let offset = 0;
    try {
      while (offset < payload.length) {
        const tagRes = readSmallVarint(payload, offset, payload.length);
        offset = tagRes.nextOffset;
        const wireType = tagRes.value & 7;
        const fieldNumber = tagRes.value >>> 3;
        if (fieldNumber <= 0) {
          return { valid: false, insertOffset: payload.length, firstOid: null, existingTargetIds };
        }
        if (wireType === WIRE_TYPE_VARINT) {
          offset = skipVarintFast(payload, offset, payload.length);
        } else if (wireType === WIRE_TYPE_FIXED64) {
          if (offset + 8 > payload.length) {
            return { valid: false, insertOffset: payload.length, firstOid: null, existingTargetIds };
          }
          offset += 8;
        } else if (wireType === WIRE_TYPE_BYTES) {
          const lenRes = readSmallVarint(payload, offset, payload.length);
          offset = lenRes.nextOffset;
          const len = lenRes.value;
          if (!Number.isSafeInteger(len) || len < 0 || offset + len > payload.length) {
            return { valid: false, insertOffset: payload.length, firstOid: null, existingTargetIds };
          }
          const elemStart = offset;
          const elemEnd = offset + len;
          offset = elemEnd;
          if (fieldNumber === 1) {
            lastElemEndOffset = elemEnd;
            if (len > 0 && (compiledTargets.length > 0 || findFirstOid && firstOid === null)) {
              try {
                const oid = scanDanmakuElemSlice(
                  payload,
                  elemStart,
                  elemEnd,
                  compiledTargets,
                  existingTargetIds,
                  findFirstOid && firstOid === null
                );
                if (oid !== null && firstOid === null) {
                  firstOid = oid;
                }
              } catch {
              }
            }
          }
        } else if (wireType === WIRE_TYPE_FIXED32) {
          if (offset + 4 > payload.length) {
            return { valid: false, insertOffset: payload.length, firstOid: null, existingTargetIds };
          }
          offset += 4;
        } else {
          return { valid: false, insertOffset: payload.length, firstOid: null, existingTargetIds };
        }
      }
    } catch {
      return { valid: false, insertOffset: payload.length, firstOid: null, existingTargetIds };
    }
    return {
      valid: true,
      insertOffset: lastElemEndOffset === -1 ? 0 : lastElemEndOffset,
      firstOid,
      existingTargetIds
    };
  }
  function extractFirstDmSegOid(payload) {
    if (payload.length === 0) return null;
    let offset = 0;
    try {
      while (offset < payload.length) {
        const tagRes = readSmallVarint(payload, offset, payload.length);
        offset = tagRes.nextOffset;
        const wireType = tagRes.value & 7;
        const fieldNumber = tagRes.value >>> 3;
        if (fieldNumber <= 0) return null;
        if (wireType === WIRE_TYPE_VARINT) {
          offset = skipVarintFast(payload, offset, payload.length);
        } else if (wireType === WIRE_TYPE_FIXED64) {
          if (offset + 8 > payload.length) return null;
          offset += 8;
        } else if (wireType === WIRE_TYPE_BYTES) {
          const lenRes = readSmallVarint(payload, offset, payload.length);
          offset = lenRes.nextOffset;
          const len = lenRes.value;
          if (!Number.isSafeInteger(len) || len < 0 || offset + len > payload.length) return null;
          const elemStart = offset;
          const elemEnd = offset + len;
          offset = elemEnd;
          if (fieldNumber === 1 && len > 0) {
            const oid = scanDanmakuElemSlice(payload, elemStart, elemEnd, [], /* @__PURE__ */ new Set(), true);
            if (oid !== null) {
              return oid;
            }
          }
        } else if (wireType === WIRE_TYPE_FIXED32) {
          if (offset + 4 > payload.length) return null;
          offset += 4;
        } else {
          return null;
        }
      }
    } catch {
      return null;
    }
    return null;
  }
  function injectDmSegMobile(payload, segments, segmentIndex, cid, nowSec = Math.floor(Date.now() / 1e3), options) {
    if (segments.length === 0) {
      return { payload, changed: false };
    }
    const returnJump = options?.returnJump === true;
    const resolvedDuration = resolveMaxVideoDuration(segments, options?.videoDuration);
    const durationMs = resolvedDuration !== void 0 ? Math.floor(resolvedDuration * 1e3) : void 0;
    const idx = segmentIndex >= 1 ? Math.floor(segmentIndex) : 1;
    const hasExplicitWindow = typeof options?.windowStartMs === "number" && typeof options?.windowEndMs === "number" && Number.isFinite(options.windowStartMs) && Number.isFinite(options.windowEndMs) && options.windowStartMs >= 0 && options.windowEndMs > options.windowStartMs;
    const windowStartMs = hasExplicitWindow ? Math.floor(options.windowStartMs) : (idx - 1) * SEGMENT_WINDOW_MS;
    const windowEndMs = hasExplicitWindow ? Math.floor(options.windowEndMs) : idx * SEGMENT_WINDOW_MS;
    const planned = [];
    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const seg = segments[segIdx];
      if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) {
        continue;
      }
      const effectiveStart = Math.max(0, seg.start);
      let effectiveEnd = seg.end;
      if (resolvedDuration !== void 0) {
        effectiveEnd = Math.min(resolvedDuration, effectiveEnd);
      }
      if (effectiveEnd - effectiveStart < 1) {
        continue;
      }
      const startMs = Math.max(0, Math.floor(effectiveStart * 1e3));
      let endMs = Math.floor(effectiveEnd * 1e3);
      if (durationMs !== void 0) {
        endMs = Math.min(durationMs, endMs);
      }
      if (endMs - startMs < 1e3) {
        continue;
      }
      for (let k = 0; k < MAX_REMINDERS_PER_SEGMENT; k += 1) {
        const progressMs = startMs + k * REMINDER_INTERVAL_MS;
        if (k > 0 && progressMs > endMs - REMINDER_END_GUARD_MS) {
          break;
        }
        if (progressMs >= windowStartMs && progressMs < windowEndMs) {
          const id = FORWARD_DANMAKU_ID_BASE + BigInt(progressMs) * 1000n + BigInt(segIdx * 10 + k);
          planned.push({
            kind: "forward",
            id,
            progressMs,
            targetMs: endMs,
            category: seg.category,
            targetSec: effectiveEnd
          });
        }
      }
      if (returnJump) {
        const returnProgressMs = durationMs !== void 0 && endMs > durationMs - RETURN_END_MARGIN_MS ? Math.max(startMs, durationMs - RETURN_END_MARGIN_MS) : endMs;
        if (returnProgressMs >= windowStartMs && returnProgressMs < windowEndMs) {
          const returnId = RETURN_DANMAKU_ID_BASE + BigInt(returnProgressMs) * 1000n + BigInt(segIdx);
          planned.push({
            kind: "return",
            id: returnId,
            progressMs: returnProgressMs,
            targetMs: startMs,
            category: seg.category,
            targetSec: effectiveStart
          });
        }
      }
    }
    if (planned.length === 0) {
      return { payload, changed: false };
    }
    const plannedIdSet = new Set(planned.map((item) => item.id.toString()));
    const scan = scanDmSegMobileWire(payload, plannedIdSet, false);
    if (!scan.valid) {
      return { payload, changed: false };
    }
    const existingIds = scan.existingTargetIds;
    let oidBigInt = 0n;
    try {
      oidBigInt = cid ? BigInt(cid) : 0n;
    } catch {
      oidBigInt = 0n;
    }
    const appended = [];
    for (const item of planned) {
      const idStr = item.id.toString();
      if (existingIds.has(idStr)) {
        continue;
      }
      existingIds.add(idStr);
      const meta = getCategoryMeta(item.category);
      const content = item.kind === "forward" ? `【🪂空降 ▸ ${meta.emoji}${meta.label}】点此跳至 ${formatTimestamp(item.targetSec)} ⏩` : `【↩回看 ▸ ${meta.emoji}${meta.label}起点】点此回到 ${formatTimestamp(item.targetSec)}`;
      appended.push(
        makeMessageField(1, [
          makeVarintField(1, item.id),
          makeVarintField(2, item.progressMs),
          makeVarintField(3, 1),
          // mode = 1 (normal scrolling danmaku, matching live Bilibili airborne)
          makeVarintField(4, AIRBORNE_DANMAKU_FONTSIZE),
          makeVarintField(5, meta.color),
          makeStringField(6, AIRBORNE_DANMAKU_MID_HASH),
          makeStringField(7, content),
          makeVarintField(8, nowSec),
          makeVarintField(9, 10),
          makeStringField(10, `airborne:${item.targetMs}`),
          makeVarintField(11, 0),
          makeStringField(12, idStr),
          makeVarintField(13, AIRBORNE_DANMAKU_ATTR),
          makeStringField(20, "0"),
          makeStringField(21, "0"),
          makeVarintField(25, 1),
          makeVarintField(26, oidBigInt),
          makeVarintField(27, 1)
        ])
      );
    }
    if (appended.length === 0) {
      return { payload, changed: false };
    }
    const appendedBytes = encodeFields(appended);
    const insertOffset = scan.insertOffset;
    const out = new Uint8Array(payload.length + appendedBytes.length);
    if (insertOffset > 0) {
      out.set(payload.subarray(0, insertOffset), 0);
    }
    out.set(appendedBytes, insertOffset);
    if (insertOffset < payload.length) {
      out.set(payload.subarray(insertOffset), insertOffset + appendedBytes.length);
    }
    return {
      payload: out,
      changed: true
    };
  }

  // src/handlers/sponsorblock.ts
  var BVID_REGEX = /^BV1[0-9A-Za-z]{9}$/;
  var TRACE_SLOT_PREFIX = "bsb:tslot:v3:";
  var TRACE_SLOT_COUNT = 32;
  var TRACE_TTL_MS = 60 * 1e3;
  var TRACE_FUTURE_SKEW_MS = 5 * 1e3;
  var TRACE_REJECT_MAX_AHEAD_MS = TRACE_TTL_MS + TRACE_FUTURE_SKEW_MS;
  var MIN_TRACE_ID_LEN = 8;
  var MAX_TRACE_ID_LEN = 128;
  var NOTIFY_STORE_KEY = "bsb:notify:v1";
  var MAX_NOTIFY_ENTRIES = 64;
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
  function makeTraceStorageKey(endpointKind, traceId) {
    return `${TRACE_SLOT_PREFIX}${getTraceSlotIndex(endpointKind, traceId)}`;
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
  function consumeTraceIdentity(endpointKind, traceId, now = Date.now()) {
    const compoundKey = makeTraceCompoundKey(endpointKind, traceId);
    const slotKey = makeTraceStorageKey(endpointKind, traceId);
    const raw = storeRead(slotKey);
    if (raw === null) {
      return null;
    }
    const parsed = parseAndFilterSlot(raw, now);
    const entries = [...parsed.entries];
    const rejectedUntil = parsed.rejectedUntil;
    const idx = entries.findIndex((r) => r.k === compoundKey);
    if (idx === -1) {
      if (parsed.dirty || entries.length === 0 && rejectedUntil === void 0) {
        writeOrDeleteSlot(slotKey, entries, rejectedUntil);
      }
      return null;
    }
    const existing = entries[idx];
    if (existing.conflict === true || existing.consumed === true) {
      if (parsed.dirty) {
        writeOrDeleteSlot(slotKey, entries, rejectedUntil);
      }
      return null;
    }
    const active = existing;
    const resolved = {
      aid: active.aid,
      bvid: active.bvid,
      cid: active.cid,
      segmentIndex: active.segmentIndex
    };
    if (active.windowStartMs !== void 0 && active.windowEndMs !== void 0) {
      resolved.windowStartMs = active.windowStartMs;
      resolved.windowEndMs = active.windowEndMs;
    }
    entries[idx] = { k: compoundKey, consumed: true, ts: active.ts };
    const marked = writeOrDeleteSlot(slotKey, entries, rejectedUntil);
    if (!marked) {
      return null;
    }
    return resolved;
  }
  function readNotifyDedupMap(now) {
    const raw = storeRead(NOTIFY_STORE_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "number" && Number.isFinite(v) && now - v < NOTIFY_DEDUP_TTL_MS) {
          out[k] = v;
        }
      }
      return out;
    } catch {
      return {};
    }
  }
  function writeNotifyDedupMap(map) {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      storeDelete(NOTIFY_STORE_KEY);
      return;
    }
    if (entries.length > MAX_NOTIFY_ENTRIES) {
      entries.sort((a, b) => a[1] - b[1]);
      const trimmed = entries.slice(entries.length - MAX_NOTIFY_ENTRIES);
      const bounded = {};
      for (const [k, v] of trimmed) {
        bounded[k] = v;
      }
      storeWrite(NOTIFY_STORE_KEY, JSON.stringify(bounded));
      return;
    }
    storeWrite(NOTIFY_STORE_KEY, JSON.stringify(map));
  }
  function maybeNotifySponsorBlockHit(bvid, cid, segments, now) {
    const resolvedDuration = resolveMaxVideoDuration(segments);
    const effectiveSegments = [];
    for (const seg of segments) {
      if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) continue;
      const start = Math.max(0, seg.start);
      const end = resolvedDuration !== void 0 ? Math.min(resolvedDuration, seg.end) : seg.end;
      if (end - start >= 1) {
        effectiveSegments.push({ start, end, category: seg.category });
      }
    }
    if (effectiveSegments.length === 0) return;
    const dedupKey = `${bvid}:${cid}`;
    const map = readNotifyDedupMap(now);
    if (map[dedupKey] !== void 0) {
      return;
    }
    const first = effectiveSegments[0];
    let content;
    if (effectiveSegments.length === 1) {
      content = `已标记 ${getCategoryChapterLabel(first.category)} ${formatTimestamp(first.start)}→${formatTimestamp(
        first.end
      )}，开启弹幕可点击空降或拖动进度条跳过`;
    } else {
      const preview = effectiveSegments.slice(0, 3).map((s) => `${getCategoryChapterLabel(s.category)} ${formatTimestamp(s.start)}→${formatTimestamp(s.end)}`).join(" · ");
      const suffix = effectiveSegments.length > 3 ? ` 等 ${effectiveSegments.length} 处` : "";
      content = `已标记 ${preview}${suffix}，开启弹幕可点击空降或拖动进度条跳过`;
    }
    const sent = notify("B站空降助手", bvid, content);
    if (sent) {
      map[dedupKey] = now;
      writeNotifyDedupMap(map);
    }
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
  function dmSegPayloadMatchesCid(resPayload, expectedCid) {
    if (resPayload.length === 0) return true;
    const firstOid = extractFirstDmSegOid(resPayload);
    return firstOid === null || firstOid === expectedCid;
  }
  async function handleSponsorBlockResponse(url, reqBody, resPayload, config, logger, reqHeaders, now = Date.now()) {
    if (!config.enableSponsorBlock) {
      return { payload: resPayload, changed: false };
    }
    const pathname = extractUrlPathname(url);
    const isViewUnite = pathname === PATH_VIEWUNITE_VIEW_PROGRESS;
    const isLegacyView = pathname === PATH_LEGACY_VIEW_PROGRESS;
    const isDmSeg = pathname === PATH_DM_SEG_MOBILE;
    if (!isViewUnite && !isLegacyView && !isDmSeg) {
      return { payload: resPayload, changed: false };
    }
    if (isDmSeg && !config.bsbDanmakuHint) {
      return { payload: resPayload, changed: false };
    }
    const endpointKind = isDmSeg ? "dm_seg" : "view_progress";
    const traceId = extractValidTraceId(reqHeaders);
    let identity = null;
    if (isDmSeg) {
      const direct = decodeDmSegMobileReq(reqBody);
      if (direct) {
        try {
          identity = {
            aid: direct.aid.toString(),
            bvid: aidToBvid(direct.aid),
            cid: direct.cid.toString(),
            segmentIndex: direct.segmentIndex,
            ...direct.windowStartMs !== void 0 && direct.windowEndMs !== void 0 ? { windowStartMs: direct.windowStartMs, windowEndMs: direct.windowEndMs } : {}
          };
        } catch {
          identity = null;
        }
      }
    } else {
      const direct = decodeViewProgressReq(reqBody);
      if (direct) {
        try {
          identity = {
            aid: direct.aid.toString(),
            bvid: aidToBvid(direct.aid),
            cid: direct.cid.toString(),
            segmentIndex: 1
          };
        } catch {
          identity = null;
        }
      }
    }
    if (identity && traceId) {
      consumeTraceIdentity(endpointKind, traceId, now);
    }
    if (!identity && traceId) {
      identity = consumeTraceIdentity(endpointKind, traceId, now);
      if (identity) {
        logger.debug(`Resolved SponsorBlock identity via trace ${endpointKind}:${traceId} -> ${identity.bvid} (cid=${identity.cid})`);
      }
    }
    if (!identity) {
      identity = resolveIdentityFromUrlOrHeaders(url, reqHeaders, isDmSeg);
    }
    if (!identity) {
      logger.info(`SponsorBlock skipped (no verifiable current-request bvid/cid or matching x-bili-trace-id) for ${url}`);
      return { payload: resPayload, changed: false };
    }
    if (isDmSeg && !dmSegPayloadMatchesCid(resPayload, identity.cid)) {
      logger.warn(
        `SponsorBlock aborted for DmSegMobile: response danmaku oid contradicts cid=${identity.cid}`
      );
      return { payload: resPayload, changed: false };
    }
    const segments = await fetchSegmentsForVideo(
      config,
      identity.bvid,
      identity.cid,
      logger,
      now,
      isDmSeg ? BSB_DM_RESPONSE_TIMEOUT_MS : BSB_TIMEOUT_MS
    );
    if (segments.length === 0) {
      return { payload: resPayload, changed: false };
    }
    let result;
    if (isViewUnite) {
      result = injectViewUniteViewProgress(resPayload, segments);
    } else if (isLegacyView) {
      result = injectLegacyViewProgress(resPayload, segments);
    } else {
      result = injectDmSegMobile(
        resPayload,
        segments,
        identity.segmentIndex,
        identity.cid,
        Math.floor(now / 1e3),
        {
          returnJump: config.bsbReturnJump,
          windowStartMs: identity.windowStartMs,
          windowEndMs: identity.windowEndMs
        }
      );
    }
    if (result.changed && config.bsbNotify) {
      maybeNotifySponsorBlockHit(identity.bvid, identity.cid, segments, now);
    }
    return result;
  }

  // src/handlers/teenager.ts
  function buildTeenagerModeStatusPayload() {
    const userModel = makeMessageField(1, [
      makeVarintField(1, 2),
      makeStringField(2, "teenagers"),
      makeVarintField(4, 0),
      makeBytesField(5, new Uint8Array(0))
    ]);
    return encodeFields([userModel]);
  }

  // src/entries/bilibili.response.ts
  function getHeaderCaseInsensitive2(headers, name) {
    if (!headers) return void 0;
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && typeof v === "string") {
        return v.trim();
      }
    }
    return void 0;
  }
  function unwrapHttpAndGrpcFrame(rawBody, status, responseHeaders) {
    if (typeof status === "number" && status !== 200) {
      return null;
    }
    if (!(rawBody instanceof Uint8Array) || rawBody.length < 5) {
      return null;
    }
    const contentEncoding = (getHeaderCaseInsensitive2(responseHeaders, "content-encoding") ?? "").toLowerCase();
    const hasHttpEncoding = contentEncoding.length > 0 && contentEncoding !== "identity";
    let grpcBytes = rawBody;
    if (hasHttpEncoding && rawBody[0] === 31 && rawBody[1] === 139) {
      if (!contentEncoding.includes("gzip")) {
        return null;
      }
      const decompressed = boundedGunzip(rawBody);
      if (!decompressed) {
        return null;
      }
      grpcBytes = decompressed;
    } else if (hasHttpEncoding && rawBody[0] !== 0 && rawBody[0] !== 1) {
      return null;
    }
    const frame = unwrapGrpcFrame(grpcBytes, status);
    if (!frame) {
      return null;
    }
    return {
      frame,
      hadHttpContentEncoding: hasHttpEncoding
    };
  }
  function buildModifiedGrpcDone(outBody, responseHeaders, stripContentEncoding) {
    if (!responseHeaders) {
      return { body: outBody };
    }
    let hasContentLength = false;
    let hasContentEncoding = false;
    for (const key of Object.keys(responseHeaders)) {
      const lower = key.toLowerCase();
      if (lower === "content-length") hasContentLength = true;
      if (lower === "content-encoding") hasContentEncoding = true;
    }
    if (!hasContentLength && !(stripContentEncoding && hasContentEncoding)) {
      return { body: outBody };
    }
    const nextHeaders = {};
    let contentLengthKey = "content-length";
    for (const [k, v] of Object.entries(responseHeaders)) {
      const lower = k.toLowerCase();
      if (lower === "content-length") {
        contentLengthKey = k;
        continue;
      }
      if (stripContentEncoding && lower === "content-encoding") {
        continue;
      }
      nextHeaders[k] = v;
    }
    if (hasContentLength) {
      nextHeaders[contentLengthKey] = String(outBody.byteLength);
    }
    return { headers: nextHeaders, body: outBody };
  }
  async function main() {
    const config = parseArguments(typeof $argument !== "undefined" ? $argument : void 0);
    const logger = createLogger(config.logLevel, "BiliResp");
    try {
      const url = typeof $request !== "undefined" && typeof $request.url === "string" ? $request.url : "";
      const status = typeof $response !== "undefined" ? $response.status : void 0;
      const rawBody = typeof $response !== "undefined" ? $response.body : void 0;
      const responseHeaders = typeof $response !== "undefined" ? $response.headers : void 0;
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
      const doneModified = (outBody) => {
        safeDone(buildModifiedGrpcDone(outBody, responseHeaders, hadHttpContentEncoding));
      };
      if (url.includes("/bilibili.app.interface.v1.Teenagers/ModeStatus")) {
        if (!config.removeTeenagerPopup) {
          safeDone({});
          return;
        }
        const out = wrapGrpcFrame(buildTeenagerModeStatusPayload(), frame.compressedFlag, frame.trailing);
        logger.info("Cleared teenager mode popup (gRPC)");
        doneModified(out);
        return;
      }
      if (url.includes("/bilibili.app.splash.v1.Splash/List")) {
        if (!config.removeSplashAd) {
          safeDone({});
          return;
        }
        const out = wrapGrpcFrame(buildEmptySplashPayload(), frame.compressedFlag, frame.trailing);
        logger.info("Cleared splash ads (gRPC)");
        doneModified(out);
        return;
      }
      if (/\/bilibili\.app\.show\.(?:popular\.)?v1\.Popular\/Index(?:\?|$)/.test(url)) {
        if (!config.removeFeedAd) {
          safeDone({});
          return;
        }
        const res = handlePopularGrpc(frame.payload);
        if (res.changed) {
          logger.info("Filtered popular feed ads (gRPC)");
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
          logger.info("Filtered dynamic feed ads (gRPC)");
          doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      if (url.includes("/bilibili.app.viewunite.v1.View/PlayPause") || url.includes("/bilibili.app.viewunite.v1.View/ViewEndPage") || url.includes("/bilibili.app.view.v1.View/TFInfo")) {
        if (!config.removePauseAd) {
          safeDone({});
          return;
        }
        const out = buildEmptyGrpcFrame(frame.compressedFlag, frame.trailing);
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
          logger.info("Cleaned viewunite ViewReply ads (gRPC)");
          doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      if (url.includes("/bilibili.app.viewunite.v1.View/AIRelateAsync")) {
        if (!config.removePauseAd) {
          safeDone({});
          return;
        }
        const res = handleViewUniteAIRelateAsyncGrpc(frame.payload);
        if (res.changed) {
          logger.info("Cleaned viewunite AIRelateAsync ads (gRPC)");
          doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      if (url.includes("/bilibili.app.viewunite.v1.View/RelatesFeed")) {
        if (!config.removePauseAd) {
          safeDone({});
          return;
        }
        const res = handleViewUniteRelatesFeedGrpc(frame.payload);
        if (res.changed) {
          logger.info("Cleaned viewunite RelatesFeed ads (gRPC)");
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
          logger.info("Cleaned legacy view.v1 ViewReply ads (gRPC)");
          doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      if (url.includes("/bilibili.app.view.v1.View/RelatesFeed")) {
        if (!config.removePauseAd) {
          safeDone({});
          return;
        }
        const res = handleLegacyRelatesFeedGrpc(frame.payload);
        if (res.changed) {
          logger.info("Cleaned legacy view.v1 RelatesFeed ads (gRPC)");
          doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      if (url.includes("/bilibili.app.playerunite.v1.Player/PlayViewUnite")) {
        let currentPayload = frame.payload;
        let changed = false;
        if (config.removePauseAd) {
          const adRes = handlePlayViewUniteGrpc(currentPayload);
          if (adRes.changed) {
            currentPayload = adRes.payload;
            changed = true;
            logger.info("Removed PlayViewUnite prompt_bar (gRPC)");
          }
        }
        if (config.enableCdnOptimize) {
          const sampleUrl = findSampleUposUrlFromGrpc(currentPayload);
          const preferredHosts = await resolvePreferredCdnHosts(config, logger, {
            sampleUposUrl: sampleUrl
          });
          const cdnRes = optimizePlayViewGrpcPayload(currentPayload, { preferredHosts });
          if (cdnRes.changed) {
            currentPayload = cdnRes.payload;
            changed = true;
            logger.info(
              `Optimized PlayViewUnite CDN streams${preferredHosts[0] ? ` (preferred=${preferredHosts[0]})` : ""}`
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
      if (url.includes("/bilibili.app.playurl.v1.PlayURL/PlayView") || url.includes("/bilibili.pgc.gateway.player.v2.PlayURL/PlayView")) {
        if (!config.enableCdnOptimize) {
          safeDone({});
          return;
        }
        const sampleUrl = findSampleUposUrlFromGrpc(frame.payload);
        const preferredHosts = await resolvePreferredCdnHosts(config, logger, {
          sampleUposUrl: sampleUrl
        });
        const cdnRes = optimizePlayViewGrpcPayload(frame.payload, { preferredHosts });
        if (cdnRes.changed) {
          logger.info(
            `Optimized PlayView CDN streams${preferredHosts[0] ? ` (preferred=${preferredHosts[0]})` : ""}`
          );
          doneModified(wrapGrpcFrame(cdnRes.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      if (url.includes("/bilibili.community.service.dm.v1.DM/DmView")) {
        if (!config.removePauseAd) {
          safeDone({});
          return;
        }
        const res = handleDmViewGrpc(frame.payload);
        if (res.changed) {
          logger.info("Cleaned DmView commercial overlays (gRPC)");
          doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      if (url.includes("/bilibili.main.community.reply.v1.Reply/MainList")) {
        if (!config.removeCommentAd) {
          safeDone({});
          return;
        }
        const res = handleReplyMainListGrpc(frame.payload);
        if (res.changed) {
          logger.info("Cleaned Reply MainList commercial slots (gRPC)");
          doneModified(wrapGrpcFrame(res.payload, frame.compressedFlag, frame.trailing));
          return;
        }
        safeDone({});
        return;
      }
      const pathname = extractUrlPathname(url);
      if (pathname === "/bilibili.app.viewunite.v1.View/ViewProgress" || pathname === "/bilibili.app.view.v1.View/ViewProgress" || pathname === "/bilibili.community.service.dm.v1.DM/DmSegMobile") {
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
    } catch (err2) {
      logger.error("Response handler error:", err2);
    }
    safeDone({});
  }
  main().catch((err2) => {
    try {
      console.log(`[BiliResp][ERROR] Unhandled failure: ${String(err2)}`);
    } catch {
    }
    safeDone({});
  });
})();
