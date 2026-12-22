import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PUBLIC_BASE_URL,
  hasUnsafePathTraversal,
  isAllowedOwnGithubRawUrl,
  normalizeStrictHttpsBaseUrl,
  parseStrictHttpsUrl,
} from './url-policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export {
  hasUnsafePathTraversal,
  isAllowedOwnGithubRawUrl,
  normalizeStrictHttpsBaseUrl,
};

const REQUIRED_ARGUMENTS = [
  'removeSplashAd',
  'removeTeenagerPopup',
  'removeFeedAd',
  'removePauseAd',
  'removeCommentAd',
  'enableSponsorBlock',
  'bsbServer',
  'bsbCategories',
  'bsbDanmakuHint',
  'bsbReturnJump',
  'bsbNotify',
  'enableCdnOptimize',
  'cdnPreference',
  'cdnCacheTtl',
  'logLevel',
];

const EXPECTED_MITM_HOSTS = [
  'grpc.biliapi.net',
  'grpc.bilibili.com',
  'app.bilibili.com',
  'app.biliapi.net',
  'app.biliapi.com',
  'api.bilibili.com',
  'api.biliapi.net',
];

const VALID_PLUGIN_POLICIES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-TINY',
  'REJECT-DROP',
  'REJECT-NO-DROP',
  'PROXY',
]);

const VALID_PROTOCOLS = new Set(['HTTP', 'HTTPS', 'TCP', 'QUIC', 'STUN', 'UDP']);
const IPV4_CIDR_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/(?:3[0-2]|[12]?\d)$/;

export const EXPECTED_PUBLIC_SCRIPT_BASE_URL = DEFAULT_PUBLIC_BASE_URL;
const EXPECTED_SCRIPT_RULE_COUNT = 14;
const EXPECTED_SCRIPT_BY_TAG = new Map([
  ['Bilibili-SponsorBlock-Prefetch', { file: 'bilibili.request.js', type: 'http-request', binary: true }],
  ['Bilibili-gRPC-Teenager', { file: 'bilibili.response.js', type: 'http-response', binary: true }],
  ['Bilibili-gRPC-Splash', { file: 'bilibili.response.js', type: 'http-response', binary: true }],
  ['Bilibili-gRPC-Feed', { file: 'bilibili.response.js', type: 'http-response', binary: true }],
  ['Bilibili-gRPC-Player', { file: 'bilibili.response.js', type: 'http-response', binary: true }],
  ['Bilibili-gRPC-Comment', { file: 'bilibili.response.js', type: 'http-response', binary: true }],
  ['Bilibili-gRPC-SponsorBlock', { file: 'bilibili.response.js', type: 'http-response', binary: true }],
  ['Bilibili-JSON-Teenager', { file: 'bilibili.json.js', type: 'http-response', binary: false }],
  ['Bilibili-JSON-Splash', { file: 'bilibili.json.js', type: 'http-response', binary: false }],
  ['Bilibili-JSON-Feed', { file: 'bilibili.json.js', type: 'http-response', binary: false }],
  ['Bilibili-JSON-PGC-Promo', { file: 'bilibili.json.js', type: 'http-response', binary: false }],
  ['Bilibili-JSON-PGC-Season', { file: 'bilibili.json.js', type: 'http-response', binary: false }],
  ['Bilibili-JSON-Comment', { file: 'bilibili.json.js', type: 'http-response', binary: false }],
  ['Bilibili-JSON-PlayURL-CDN', { file: 'bilibili.json.js', type: 'http-response', binary: false }],
]);

const FORBIDDEN_PATTERNS = [
  { label: 'deleted bsbsb.top domain', regex: /bsbsb\.top/i },
  { label: 'external jsDelivr URL', regex: /cdn\.jsdelivr\.net/i },
  { label: 'GitHub Gist URL', regex: /gist\.github(?:usercontent)?\.com/i },
  { label: 'unrequested account/myinfo tampering', regex: /account\/myinfo/i },
];

function stripTrailingSyntaxDelimiters(token) {
  let out = token;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last === ',' || last === '.') {
      out = out.slice(0, -1);
      continue;
    }
    if (last === ')') {
      let openCount = 0;
      let closeCount = 0;
      for (let i = 0; i < out.length; i += 1) {
        if (out[i] === '(') openCount += 1;
        else if (out[i] === ')') closeCount += 1;
      }
      if (closeCount > openCount) {
        out = out.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return out;
}

function getMatchedCloseDelimiter(openChar) {
  if (openChar === '"' || openChar === "'" || openChar === '`') return openChar;
  if (openChar === '<') return '>';
  return '';
}

function extractMatchedDelimiterToken(content, outerStart, valueStart, scanFrom, extraStopRegex = null) {
  const openChar = outerStart > 0 ? content[outerStart - 1] : '';
  const closeChar = getMatchedCloseDelimiter(openChar);
  let end = scanFrom;
  while (end < content.length) {
    const ch = content[end];
    if (/[\u0000-\u001f\u007f\s]/.test(ch)) break;
    if (closeChar && ch === closeChar) break;
    if (extraStopRegex && extraStopRegex.test(ch)) break;
    end += 1;
  }
  const rawToken = content.slice(valueStart, end);
  return closeChar ? rawToken : stripTrailingSyntaxDelimiters(rawToken);
}

export function findForbiddenReferencesInContent(content, relPath) {
  const errors = [];
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(content)) {
      errors.push(`${relPath}: contains forbidden ${rule.label}`);
    }
  }

  // Strictly forbid every raw.githubusercontent.com occurrence EXCEPT this repository's own HTTPS path.
  // Match outer opening delimiter (`"`, `'`, `` ` ``, `<`) to its exact closing delimiter so embedded
  // mismatched quotes/angle brackets are preserved verbatim and rejected by `isAllowedOwnGithubRawUrl`.
  // When unquoted, stop only on whitespace/control chars and strip only trailing `,`/`.` and unmatched `)`.
  const LOON_IMPORT_PREFIX = 'loon://import?plugin=';
  const LOON_ENCODED_HTTPS_PREFIX = `${LOON_IMPORT_PREFIX}https%3a%2f%2f`;
  const rawHostRegex = /raw\.githubusercontent\.com/gi;
  let match;
  while ((match = rawHostRegex.exec(content)) !== null) {
    const hostStart = match.index;
    const prefixStart = hostStart - 8;
    const hasHttpsScheme =
      prefixStart >= 0 && content.slice(prefixStart, hostStart).toLowerCase() === 'https://';
    const charBeforeScheme = prefixStart > 0 ? content[prefixStart - 1] : '';
    const hasCleanSchemeBoundary = !charBeforeScheme || !/[a-z0-9+.\-/]/i.test(charBeforeScheme);

    if (hasHttpsScheme && hasCleanSchemeBoundary) {
      const candidateUrl = extractMatchedDelimiterToken(
        content,
        prefixStart,
        prefixStart,
        hostStart + match[0].length
      );
      if (!isAllowedOwnGithubRawUrl(candidateUrl)) {
        errors.push(
          `${relPath}: contains forbidden external GitHub raw script URL '${candidateUrl}'`
        );
        break;
      }
      continue;
    }

    const loonStart = hostStart - LOON_ENCODED_HTTPS_PREFIX.length;
    const hasLoonImportPrefix =
      loonStart >= 0 &&
      content.slice(loonStart, hostStart).toLowerCase() === LOON_ENCODED_HTTPS_PREFIX;
    const charBeforeLoon = loonStart > 0 ? content[loonStart - 1] : '';
    const hasCleanLoonBoundary = !charBeforeLoon || !/[a-z0-9+.\-/]/i.test(charBeforeLoon);

    if (hasLoonImportPrefix && hasCleanLoonBoundary) {
      const encodedParamStart = loonStart + LOON_IMPORT_PREFIX.length;
      const rawEncodedToken = extractMatchedDelimiterToken(
        content,
        loonStart,
        encodedParamStart,
        hostStart + match[0].length,
        /[&#]/
      );
      let decodedPluginUrl = '';
      try {
        decodedPluginUrl = decodeURIComponent(rawEncodedToken);
      } catch {
        decodedPluginUrl = '';
      }
      if (!isAllowedOwnGithubRawUrl(decodedPluginUrl)) {
        errors.push(
          `${relPath}: contains forbidden external GitHub raw script URL '${decodedPluginUrl || rawEncodedToken}'`
        );
        break;
      }
      continue;
    }

    errors.push(`${relPath}: contains forbidden external GitHub raw script URL`);
    break;
  }

  return errors;
}

const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function collectFiles(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function parsePluginFile(content) {
  const lines = content.split(/\r?\n/);
  const headers = new Map();
  const sections = new Map();
  let currentSection = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#!')) {
      const eqIdx = line.indexOf('=');
      if (eqIdx > 2) {
        const key = line.slice(2, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        headers.set(key, val);
      }
      continue;
    }

    if (line.startsWith('#') || line.startsWith('//')) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      if (!sections.has(currentSection)) {
        sections.set(currentSection, []);
      }
      continue;
    }

    if (currentSection) {
      sections.get(currentSection).push({ line, lineNumber: i + 1 });
    }
  }

  return { headers, sections };
}

/**
 * Recursively expands regex alternation groups `(?:a|b)` / `(a|b)` in a host expression
 * into concrete hostnames without filtering against any allowlist.
 */
function expandHostRegexExpression(expr) {
  let results = [''];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i];
    if (ch === '\\' && i + 1 < expr.length) {
      const literal = expr[i + 1];
      results = results.map((prefix) => prefix + literal);
      i += 2;
      continue;
    }
    if (ch === '(') {
      // Find matching closing paren
      let depth = 1;
      let j = i + 1;
      while (j < expr.length && depth > 0) {
        if (expr[j] === '\\') {
          j += 2;
          continue;
        }
        if (expr[j] === '(') depth += 1;
        else if (expr[j] === ')') depth -= 1;
        j += 1;
      }
      if (depth !== 0) {
        return [];
      }
      let inner = expr.slice(i + 1, j - 1);
      if (inner.startsWith('?:')) {
        inner = inner.slice(2);
      }
      // Split inner by top-level '|'
      const branches = [];
      let cur = '';
      let bDepth = 0;
      for (let k = 0; k < inner.length; k += 1) {
        const c = inner[k];
        if (c === '\\' && k + 1 < inner.length) {
          cur += c + inner[k + 1];
          k += 1;
          continue;
        }
        if (c === '(') bDepth += 1;
        else if (c === ')') bDepth -= 1;
        if (c === '|' && bDepth === 0) {
          branches.push(cur);
          cur = '';
        } else {
          cur += c;
        }
      }
      branches.push(cur);

      const expandedBranches = [];
      for (const branch of branches) {
        expandedBranches.push(...expandHostRegexExpression(branch));
      }
      const nextResults = [];
      for (const prefix of results) {
        for (const suffix of expandedBranches) {
          nextResults.push(prefix + suffix);
        }
      }
      results = nextResults;
      i = j;
      continue;
    }
    results = results.map((prefix) => prefix + ch);
    i += 1;
  }

  return results;
}

export function extractHostsFromPattern(pattern) {
  const hosts = new Set();
  // Match scheme `^https?:\/\/` or `^https:\/\/` followed by host regex up to first `\/`
  const schemeMatch = /^\^?https\??:\\\/\\\//.exec(pattern);
  if (!schemeMatch) {
    return hosts;
  }
  const rest = pattern.slice(schemeMatch[0].length);
  // Find first unescaped `\/` or `/` terminating the authority/host part
  let endIdx = -1;
  let depth = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '\\' && i + 1 < rest.length) {
      if (rest[i + 1] === '/' && depth === 0) {
        endIdx = i;
        break;
      }
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '/' && depth === 0) {
      endIdx = i;
      break;
    }
  }
  const hostExpr = endIdx === -1 ? rest : rest.slice(0, endIdx);
  for (const h of expandHostRegexExpression(hostExpr)) {
    const cleaned = h.trim();
    if (cleaned && /^[a-z0-9.-]+$/i.test(cleaned)) {
      hosts.add(cleaned.toLowerCase());
    }
  }
  return hosts;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let current = '';
  let parenDepth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) return { parts: [], unbalanced: true };
    }
    if (ch === ',' && parenDepth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (parenDepth !== 0) return { parts: [], unbalanced: true };
  if (current.trim()) parts.push(current.trim());
  return { parts, unbalanced: false };
}

function validateSubRuleAtom(atom, ctxPrefix) {
  const errors = [];
  const trimmed = atom.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) {
    errors.push(`${ctxPrefix}: logical sub-rule '${trimmed}' must be wrapped in (...)`);
    return errors;
  }
  const inner = trimmed.slice(1, -1).trim();
  const { parts, unbalanced } = splitTopLevelCommas(inner);
  if (unbalanced || parts.length < 2) {
    errors.push(`${ctxPrefix}: malformed logical sub-rule '${trimmed}'`);
    return errors;
  }
  const type = parts[0].toUpperCase();
  const value = parts[1];
  if (type === 'DOMAIN' || type === 'DOMAIN-SUFFIX' || type === 'DOMAIN-KEYWORD') {
    if (!value || /\s/.test(value)) {
      errors.push(`${ctxPrefix}: invalid ${type} value '${value}'`);
    }
  } else if (type === 'PROTOCOL') {
    if (!VALID_PROTOCOLS.has(value.toUpperCase())) {
      errors.push(`${ctxPrefix}: unsupported PROTOCOL value '${value}'`);
    }
  } else if (type === 'DEST-PORT') {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push(`${ctxPrefix}: invalid DEST-PORT value '${value}'`);
    }
  } else if (type === 'IP-CIDR') {
    if (!IPV4_CIDR_REGEX.test(value)) {
      errors.push(`${ctxPrefix}: invalid IP-CIDR value '${value}'`);
    }
  } else if (type === 'AND' || type === 'OR' || type === 'NOT') {
    if (!value.startsWith('(') || !value.endsWith(')')) {
      errors.push(`${ctxPrefix}: nested ${type} sub-rule must wrap children in (...)`);
    } else {
      const nested = splitTopLevelCommas(value.slice(1, -1));
      if (nested.unbalanced || nested.parts.length === 0) {
        errors.push(`${ctxPrefix}: malformed nested ${type} sub-rule '${trimmed}'`);
      } else {
        for (const child of nested.parts) {
          errors.push(...validateSubRuleAtom(child, ctxPrefix));
        }
      }
    }
  } else {
    errors.push(`${ctxPrefix}: unsupported logical sub-rule type '${type}'`);
  }
  return errors;
}

export function validateRuleLine(line, ctxPrefix) {
  const errors = [];
  const { parts, unbalanced } = splitTopLevelCommas(line);
  if (unbalanced || parts.length < 3) {
    errors.push(`${ctxPrefix}: malformed [Rule] line '${line}'`);
    return errors;
  }

  const ruleType = parts[0].toUpperCase();
  if (ruleType === 'AND' || ruleType === 'OR' || ruleType === 'NOT') {
    if (parts.length !== 3) {
      errors.push(`${ctxPrefix}: ${ruleType} rule must have 3 top-level parts: ${ruleType},((...)),POLICY`);
      return errors;
    }
    const group = parts[1];
    const policy = parts[2].toUpperCase();
    if (!VALID_PLUGIN_POLICIES.has(policy)) {
      errors.push(`${ctxPrefix}: unsupported plugin rule policy '${parts[2]}'`);
    }
    if (!group.startsWith('(') || !group.endsWith(')')) {
      errors.push(`${ctxPrefix}: ${ruleType} rule conditions must be wrapped in (...)`);
      return errors;
    }
    const children = splitTopLevelCommas(group.slice(1, -1));
    if (children.unbalanced || children.parts.length === 0) {
      errors.push(`${ctxPrefix}: malformed ${ruleType} condition group '${group}'`);
      return errors;
    }
    if (ruleType === 'NOT' && children.parts.length !== 1) {
      errors.push(`${ctxPrefix}: NOT rule must contain exactly 1 sub-rule`);
    }
    for (const child of children.parts) {
      errors.push(...validateSubRuleAtom(child, ctxPrefix));
    }
    return errors;
  }

  if (ruleType === 'DOMAIN' || ruleType === 'DOMAIN-SUFFIX' || ruleType === 'DOMAIN-KEYWORD') {
    if (!parts[1] || /\s/.test(parts[1])) {
      errors.push(`${ctxPrefix}: invalid ${ruleType} target '${parts[1]}'`);
    }
    if (!VALID_PLUGIN_POLICIES.has(parts[2].toUpperCase())) {
      errors.push(`${ctxPrefix}: unsupported plugin rule policy '${parts[2]}'`);
    }
    return errors;
  }

  if (ruleType === 'IP-CIDR') {
    if (!IPV4_CIDR_REGEX.test(parts[1])) {
      errors.push(`${ctxPrefix}: invalid IP-CIDR '${parts[1]}'`);
    }
    const policy = parts[2].toUpperCase();
    if (!VALID_PLUGIN_POLICIES.has(policy)) {
      errors.push(`${ctxPrefix}: unsupported plugin rule policy '${parts[2]}'`);
    }
    if (policy.startsWith('REJECT')) {
      errors.push(
        `${ctxPrefix}: unscoped global IP-CIDR REJECT ('${parts[1]}') is forbidden in plugin [Rule] to avoid impacting unrelated apps`
      );
    }
    if (parts[3] && parts[3].toLowerCase() !== 'no-resolve') {
      errors.push(`${ctxPrefix}: unsupported IP-CIDR option '${parts[3]}'`);
    }
    return errors;
  }

  if (ruleType === 'URL-REGEX') {
    const policy = parts[parts.length - 1];
    const regexStr = parts.slice(1, -1).join(',');
    if (!VALID_PLUGIN_POLICIES.has(policy.toUpperCase())) {
      errors.push(`${ctxPrefix}: unsupported plugin rule policy '${policy}'`);
    }
    try {
      new RegExp(regexStr);
    } catch (err) {
      errors.push(`${ctxPrefix}: invalid URL-REGEX '${regexStr}': ${err.message}`);
    }
    return errors;
  }

  if (ruleType === 'PROTOCOL') {
    if (!VALID_PROTOCOLS.has(parts[1].toUpperCase())) {
      errors.push(`${ctxPrefix}: unsupported PROTOCOL value '${parts[1]}'`);
    }
    if (!VALID_PLUGIN_POLICIES.has(parts[2].toUpperCase())) {
      errors.push(`${ctxPrefix}: unsupported plugin rule policy '${parts[2]}'`);
    }
    return errors;
  }

  errors.push(`${ctxPrefix}: unsupported [Rule] type '${ruleType}'`);
  return errors;
}

/**
 * Splits a Loon [Script] parameter list on top-level commas while preserving commas inside
 * `{...}`, `[...]`, and quoted strings.
 */
function splitScriptParams(paramsStr) {
  const parts = [];
  let current = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  let quoteChar = '';

  for (let i = 0; i < paramsStr.length; i += 1) {
    const ch = paramsStr[i];
    if (quoteChar) {
      current += ch;
      if (ch === quoteChar && paramsStr[i - 1] !== '\\') {
        quoteChar = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      current += ch;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;

    if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }

  if (current.trim()) {
    parts.push(current.trim());
  }
  return { parts, unbalanced: braceDepth !== 0 || bracketDepth !== 0 || quoteChar !== '' };
}

/**
 * Validates `argument=...` syntax for Loon classic http-request / http-response script rules.
 *
 * Valid forms in Loon:
 *   1. Plugin variable list: `argument={arg1,arg2}` where every token is a bare identifier
 *      declared in `[Argument]` (no `${...}`, no `k:v`, no `k=v`).
 *   2. Bracket template string: `argument=[k1={arg1}&k2={arg2}]` where every `{arg}` references
 *      a declared `[Argument]` identifier and no `${...}` template is used.
 */
export function validateClassicScriptArgument(argValue, declaredArgs, usedArgs, ctxPrefix) {
  const errors = [];
  const trimmed = argValue.trim();

  if (!trimmed) {
    errors.push(`${ctxPrefix}: empty argument= value`);
    return errors;
  }

  // `${...}` is only valid inside Loon Script v2 `script("...", {${a}})`, never in http-request/http-response.
  if (trimmed.includes('${')) {
    errors.push(
      `${ctxPrefix}: invalid-plugin-variable: '\${...}' syntax is invalid inside http-request/http-response argument= (use argument={var1,var2} or argument=[k={var1}])`
    );
    return errors;
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) {
      errors.push(`${ctxPrefix}: invalid-plugin-variable: argument={} cannot be empty`);
      return errors;
    }
    const seen = new Set();
    for (const rawItem of inner.split(',')) {
      const item = rawItem.trim();
      if (!IDENTIFIER_REGEX.test(item)) {
        errors.push(
          `${ctxPrefix}: invalid-plugin-variable: '${item}' inside argument={...} must be a bare [Argument] identifier (e.g. argument={removeSplashAd,logLevel})`
        );
        continue;
      }
      if (seen.has(item)) {
        errors.push(`${ctxPrefix}: duplicate variable '${item}' in argument={...}`);
      }
      seen.add(item);
      usedArgs.add(item);
      if (!declaredArgs.has(item)) {
        errors.push(`${ctxPrefix}: argument variable '${item}' has no matching [Argument] entry`);
      }
    }
    return errors;
  }

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    let depth = 0;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '{') {
        depth += 1;
        if (depth > 1) {
          errors.push(`${ctxPrefix}: invalid-plugin-variable: nested '{' inside argument=[...]`);
          return errors;
        }
      } else if (ch === '}') {
        depth -= 1;
        if (depth < 0) {
          errors.push(`${ctxPrefix}: invalid-plugin-variable: unmatched '}' inside argument=[...]`);
          return errors;
        }
      }
    }
    if (depth !== 0) {
      errors.push(`${ctxPrefix}: invalid-plugin-variable: unmatched '{' inside argument=[...]`);
      return errors;
    }

    const placeholderRegex = /\{([^}]*)\}/g;
    let phMatch;
    while ((phMatch = placeholderRegex.exec(inner)) !== null) {
      const argName = phMatch[1].trim();
      if (!IDENTIFIER_REGEX.test(argName)) {
        errors.push(
          `${ctxPrefix}: invalid-plugin-variable: placeholder '${phMatch[0]}' inside argument=[...] is not a valid identifier`
        );
        continue;
      }
      usedArgs.add(argName);
      if (!declaredArgs.has(argName)) {
        errors.push(
          `${ctxPrefix}: placeholder '${phMatch[0]}' has no matching [Argument] entry`
        );
      }
    }
    return errors;
  }

  errors.push(
    `${ctxPrefix}: invalid-plugin-variable: unsupported argument= syntax '${trimmed}' (expected argument={var1,var2} or argument=[...])`
  );
  return errors;
}

export async function validatePluginContent(content, filePath, options = {}) {
  const {
    checkLocalPaths = true,
    rootDir = ROOT_DIR,
    localMode = false,
    expectedBaseUrl = localMode ? '' : EXPECTED_PUBLIC_SCRIPT_BASE_URL,
    enforceRuleCount = true,
  } = options;
  const errors = [];
  const relPath = path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath;
  const isLpx = filePath.endsWith('.lpx');
  const { headers, sections } = parsePluginFile(content);

  let normalizedExpectedBaseUrl = '';
  if (!localMode) {
    normalizedExpectedBaseUrl = normalizeStrictHttpsBaseUrl(expectedBaseUrl) ?? '';
    if (!normalizedExpectedBaseUrl) {
      errors.push(`${relPath}: invalid expectedBaseUrl '${expectedBaseUrl}'`);
    }
  }

  // 1. Required headers
  for (const h of ['name', 'desc']) {
    if (!headers.get(h)) {
      errors.push(`${relPath}: missing required header #!${h}`);
    }
  }
  if (isLpx && !headers.get('loon_version')) {
    errors.push(`${relPath}: missing required #!loon_version header for .lpx`);
  }

  // 2. Valid sections
  const mitmKey = isLpx ? 'MitM' : 'MITM';
  for (const sec of ['Argument', 'Rule', 'Script', mitmKey]) {
    if (!sections.has(sec)) {
      errors.push(`${relPath}: missing required section [${sec}]`);
    }
  }

  // 3. Parse [Argument]
  const declaredArgs = new Set();
  for (const entry of sections.get('Argument') ?? []) {
    const eqIdx = entry.line.indexOf('=');
    if (eqIdx <= 0) {
      errors.push(`${relPath}:${entry.lineNumber}: malformed [Argument] line`);
      continue;
    }
    const argKey = entry.line.slice(0, eqIdx).trim();
    if (!IDENTIFIER_REGEX.test(argKey)) {
      errors.push(`${relPath}:${entry.lineNumber}: invalid [Argument] name '${argKey}'`);
      continue;
    }
    declaredArgs.add(argKey);
  }
  for (const reqArg of REQUIRED_ARGUMENTS) {
    if (!declaredArgs.has(reqArg)) {
      errors.push(`${relPath}: missing required [Argument] '${reqArg}'`);
    }
  }

  // 3.5. Parse & validate [Rule]
  const ruleLines = sections.get('Rule') ?? [];
  if (ruleLines.length === 0) {
    errors.push(`${relPath}: [Rule] section is empty`);
  }
  let hasHttpdnsDomainRule = false;
  let hasHttpdnsPathRule = false;
  let hasQuicRejectRule = false;
  const ruleRegexHosts = new Set();
  for (const entry of ruleLines) {
    const ctxPrefix = `${relPath}:${entry.lineNumber}`;
    errors.push(...validateRuleLine(entry.line, ctxPrefix));
    if (/^DOMAIN\s*,\s*httpdns\.bilivideo\.com\s*,\s*REJECT$/i.test(entry.line)) {
      hasHttpdnsDomainRule = true;
    }
    if (/^URL-REGEX\s*,/i.test(entry.line) && /\/x\\\/resource\\\/ip/i.test(entry.line) && /,\s*REJECT$/i.test(entry.line)) {
      hasHttpdnsPathRule = true;
    }
    if (/^URL-REGEX\s*,/i.test(entry.line)) {
      const { parts } = splitTopLevelCommas(entry.line);
      if (parts.length >= 3) {
        const rxStr = parts.slice(1, -1).join(',');
        for (const h of extractHostsFromPattern(rxStr)) {
          ruleRegexHosts.add(h);
        }
      }
    }
    if (/PROTOCOL\s*,\s*QUIC/i.test(entry.line) && /,\s*REJECT$/i.test(entry.line)) {
      hasQuicRejectRule = true;
    }
  }
  if (!hasHttpdnsDomainRule) {
    errors.push(`${relPath}: [Rule] missing HTTPDNS rule for httpdns.bilivideo.com`);
  }
  if (!hasHttpdnsPathRule) {
    errors.push(`${relPath}: [Rule] missing Bilibili /x/resource/ip URL-REGEX REJECT rule`);
  }
  if (!hasQuicRejectRule) {
    errors.push(`${relPath}: [Rule] missing QUIC REJECT rule for Bilibili domains`);
  }

  // 4. Parse [MitM] / [MITM]
  const mitmHosts = new Set();
  for (const entry of sections.get(mitmKey) ?? []) {
    if (/^h2\s*=/i.test(entry.line)) {
      errors.push(`${relPath}:${entry.lineNumber}: [${mitmKey}] MUST NOT include Surge-only 'h2 =' directive`);
      continue;
    }
    const match = /^hostname\s*=\s*(.+)$/i.exec(entry.line);
    if (match) {
      for (const h of match[1].split(',')) {
        const cleaned = h.trim().toLowerCase();
        if (cleaned) mitmHosts.add(cleaned);
      }
    }
  }
  for (const expectedHost of EXPECTED_MITM_HOSTS) {
    if (!mitmHosts.has(expectedHost)) {
      errors.push(`${relPath}: [${mitmKey}] missing required host '${expectedHost}'`);
    }
  }
  if (mitmHosts.has('bsb.mugendaimewtype.com')) {
    errors.push(`${relPath}: [${mitmKey}] MUST NOT include bsb.mugendaimewtype.com`);
  }
  for (const host of ruleRegexHosts) {
    if (!mitmHosts.has(host)) {
      errors.push(`${relPath}: [Rule] URL-REGEX host '${host}' is not covered by [${mitmKey}]`);
    }
  }

  // 5. Parse [Script]
  const usedArgs = new Set();
  const targetedScriptHosts = new Set();
  const seenTags = new Set();
  const scriptLines = sections.get('Script') ?? [];
  const normalizedRelDir = path.dirname(relPath.replace(/\\/g, '/'));
  const relDirBase = normalizedRelDir === '.' ? '' : path.basename(normalizedRelDir).toLowerCase();

  if (scriptLines.length === 0) {
    errors.push(`${relPath}: [Script] section is empty`);
  } else if (enforceRuleCount && scriptLines.length !== EXPECTED_SCRIPT_RULE_COUNT) {
    errors.push(
      `${relPath}: expected exactly ${EXPECTED_SCRIPT_RULE_COUNT} [Script] rules, found ${scriptLines.length}`
    );
  }

  for (const entry of scriptLines) {
    const ctxPrefix = `${relPath}:${entry.lineNumber}`;
    const match = /^(http-request|http-response)\s+(\S+)\s+(.+)$/.exec(entry.line);
    if (!match) {
      errors.push(`${ctxPrefix}: invalid [Script] rule syntax`);
      continue;
    }
    const ruleType = match[1];
    const pattern = match[2];
    const paramsStr = match[3];

    if (pattern.endsWith(',')) {
      errors.push(`${ctxPrefix}: URL regex must be separated from script-path by space, not comma`);
    }

    try {
      new RegExp(pattern);
    } catch (err) {
      errors.push(`${ctxPrefix}: invalid URL regex '${pattern}': ${err.message}`);
    }

    const patternHosts = extractHostsFromPattern(pattern);
    if (patternHosts.size === 0) {
      errors.push(`${ctxPrefix}: could not extract concrete host(s) from URL regex '${pattern}'`);
    }
    for (const host of patternHosts) {
      targetedScriptHosts.add(host);
      if (!mitmHosts.has(host)) {
        errors.push(`${ctxPrefix}: targeted host '${host}' is not covered by [${mitmKey}]`);
      }
    }

    const { parts, unbalanced } = splitScriptParams(paramsStr);
    if (unbalanced) {
      errors.push(`${ctxPrefix}: unbalanced braces, brackets, or quotes in [Script] parameters`);
      continue;
    }

    let scriptPathVal = '';
    let scriptPathCount = 0;
    let binaryBodyMode = false;
    let tagVal = '';
    let hasArgumentParam = false;
    const seenParamKeys = new Set();

    for (const param of parts) {
      const eqIdx = param.indexOf('=');
      if (eqIdx <= 0) {
        errors.push(`${ctxPrefix}: malformed [Script] parameter '${param}'`);
        continue;
      }
      const rawKey = param.slice(0, eqIdx).trim();
      const key = rawKey.toLowerCase();
      const val = param.slice(eqIdx + 1).trim();

      if (seenParamKeys.has(key)) {
        if (key === 'script-path') {
          errors.push(`${ctxPrefix}: duplicate script-path parameter '${rawKey}' on [Script] rule`);
        } else {
          errors.push(`${ctxPrefix}: duplicate [Script] parameter '${rawKey}'`);
        }
      }
      seenParamKeys.add(key);

      if (key === 'script-path') {
        scriptPathCount += 1;
        scriptPathVal = val;
      } else if (key === 'binary-body-mode') {
        binaryBodyMode = val.toLowerCase() === 'true';
      } else if (key === 'tag') {
        tagVal = val;
      } else if (key === 'argument') {
        hasArgumentParam = true;
        errors.push(...validateClassicScriptArgument(val, declaredArgs, usedArgs, ctxPrefix));
      } else if (val.includes('${')) {
        errors.push(
          `${ctxPrefix}: invalid-plugin-variable: '\${...}' is not valid in parameter '${rawKey}' of http-request/http-response`
        );
      }
    }

    if (!tagVal) {
      errors.push(`${ctxPrefix}: missing tag= on [Script] rule`);
    } else if (seenTags.has(tagVal)) {
      errors.push(`${ctxPrefix}: duplicate [Script] tag '${tagVal}'`);
    } else {
      seenTags.add(tagVal);
    }

    const typeExpectedScriptFile =
      ruleType === 'http-request'
        ? 'bilibili.request.js'
        : binaryBodyMode
          ? 'bilibili.response.js'
          : 'bilibili.json.js';

    const tagSpec = tagVal ? EXPECTED_SCRIPT_BY_TAG.get(tagVal) : undefined;
    if (tagSpec) {
      if (tagSpec.type !== ruleType || tagSpec.binary !== binaryBodyMode) {
        errors.push(
          `${ctxPrefix}: [Script] rule type/binary-body-mode (${ruleType}, binary=${binaryBodyMode}) mismatches tag '${tagVal}' (expected ${tagSpec.type}, binary=${tagSpec.binary})`
        );
      }
    }
    const expectedScriptFile = tagSpec ? tagSpec.file : typeExpectedScriptFile;

    if (scriptPathCount === 0 || !scriptPathVal) {
      errors.push(`${ctxPrefix}: missing script-path`);
    } else if (localMode) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(scriptPathVal)) {
        errors.push(`${ctxPrefix}: local mode forbids remote script-path '${scriptPathVal}'`);
      } else if (hasUnsafePathTraversal(scriptPathVal)) {
        errors.push(`${ctxPrefix}: unsafe path traversal in local script-path '${scriptPathVal}'`);
      } else {
        const expectedLocalPath =
          relDirBase === 'dist'
            ? expectedScriptFile
            : relDirBase === 'plugin'
              ? `dist/${expectedScriptFile}`
              : null;

        if (expectedLocalPath !== null) {
          if (scriptPathVal !== expectedLocalPath) {
            errors.push(
              `${ctxPrefix}: unexpected local script-path '${scriptPathVal}' for ${relDirBase}/ plugin (expected '${expectedLocalPath}')`
            );
          }
        } else if (
          scriptPathVal !== expectedScriptFile &&
          scriptPathVal !== `dist/${expectedScriptFile}`
        ) {
          errors.push(
            `${ctxPrefix}: unexpected local script-path '${scriptPathVal}' (expected '${expectedScriptFile}' or 'dist/${expectedScriptFile}')`
          );
        }

        if (checkLocalPaths) {
          const relToPlugin = path.resolve(path.dirname(filePath), scriptPathVal);
          const relToRoot = path.resolve(rootDir, scriptPathVal);
          if (!(await fileExists(relToPlugin)) && !(await fileExists(relToRoot))) {
            errors.push(`${ctxPrefix}: local script-path '${scriptPathVal}' does not exist`);
          }
        }
      }
    } else if (normalizedExpectedBaseUrl) {
      const expectedFullUrl = `${normalizedExpectedBaseUrl}/${expectedScriptFile}`;
      const parsedScript = parseStrictHttpsUrl(scriptPathVal, { stripTrailingSlash: false });
      if (!parsedScript) {
        errors.push(`${ctxPrefix}: invalid or unsafe remote script-path '${scriptPathVal}'`);
      } else if (parsedScript.normalized !== expectedFullUrl || scriptPathVal !== expectedFullUrl) {
        errors.push(
          `${ctxPrefix}: unexpected script-path '${scriptPathVal}' (expected '${expectedFullUrl}')`
        );
      }
    }

    if (!hasArgumentParam) {
      errors.push(`${ctxPrefix}: missing argument= binding on [Script] rule`);
    }
  }

  for (const host of mitmHosts) {
    if (!targetedScriptHosts.has(host) && !ruleRegexHosts.has(host)) {
      errors.push(`${relPath}: [${mitmKey}] contains redundant host '${host}' not referenced by any [Script] or [Rule]`);
    }
  }

  for (const argName of declaredArgs) {
    if (!usedArgs.has(argName)) {
      errors.push(`${relPath}: [Argument] '${argName}' is never referenced in [Script]`);
    }
  }

  errors.push(...findForbiddenReferencesInContent(content, relPath));

  return errors;
}

export function parseValidatorCliArgs(argv) {
  let localMode = false;
  let explicitBaseUrl = false;
  let expectedBaseUrl = EXPECTED_PUBLIC_SCRIPT_BASE_URL;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local') {
      localMode = true;
    } else if (arg === '--base-url') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('Missing value for --base-url.');
      }
      expectedBaseUrl = argv[i + 1];
      explicitBaseUrl = true;
      i += 1;
    } else if (arg.startsWith('--base-url=')) {
      expectedBaseUrl = arg.slice('--base-url='.length);
      explicitBaseUrl = true;
    }
  }

  if (localMode && explicitBaseUrl) {
    throw new Error('Cannot combine --local and --base-url.');
  }
  if (localMode) {
    return { localMode: true, expectedBaseUrl: '' };
  }

  if (expectedBaseUrl.includes(',')) {
    throw new Error(
      `Invalid --base-url value (bare comma ',' is forbidden; percent-encode as %2C): ${expectedBaseUrl}`
    );
  }
  const normalized = normalizeStrictHttpsBaseUrl(expectedBaseUrl);
  if (!normalized) {
    throw new Error(`Invalid --base-url value (strict HTTPS base URL required): ${expectedBaseUrl}`);
  }
  return { localMode: false, expectedBaseUrl: normalized };
}

async function validatePlugin(filePath, validationOptions) {
  const content = await readFile(filePath, 'utf8');
  return validatePluginContent(content, filePath, {
    checkLocalPaths: true,
    rootDir: ROOT_DIR,
    ...validationOptions,
  });
}

async function scanForbiddenReferences() {
  const errors = [];
  const dirsToScan = [
    path.join(ROOT_DIR, 'src'),
    path.join(ROOT_DIR, 'plugin'),
    path.join(ROOT_DIR, 'dist'),
  ];

  for (const dir of dirsToScan) {
    if (!(await fileExists(dir))) {
      errors.push(`Expected directory missing: ${path.relative(ROOT_DIR, dir)}`);
      continue;
    }
    const files = await collectFiles(dir);
    for (const file of files) {
      const content = await readFile(file, 'utf8');
      errors.push(...findForbiddenReferencesInContent(content, path.relative(ROOT_DIR, file)));
    }
  }
  return errors;
}

async function main() {
  const validationOptions = parseValidatorCliArgs(process.argv.slice(2));
  const pluginFiles = [
    path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'),
    path.join(ROOT_DIR, 'plugin/bilibili-purify.plugin'),
    path.join(ROOT_DIR, 'dist/bilibili-purify.lpx'),
    path.join(ROOT_DIR, 'dist/bilibili-purify.plugin'),
  ];

  const allErrors = [];

  for (const pf of pluginFiles) {
    if (!(await fileExists(pf))) {
      allErrors.push(`Missing expected plugin artifact: ${path.relative(ROOT_DIR, pf)}`);
      continue;
    }
    allErrors.push(...(await validatePlugin(pf, validationOptions)));
  }

  allErrors.push(...(await scanForbiddenReferences()));

  if (allErrors.length > 0) {
    console.error('Plugin validation FAILED:');
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `Plugin validation PASSED (${pluginFiles.length} plugin files checked, ${validationOptions.localMode ? 'local mode' : `base URL: ${validationOptions.expectedBaseUrl}`}, 0 forbidden references).`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
