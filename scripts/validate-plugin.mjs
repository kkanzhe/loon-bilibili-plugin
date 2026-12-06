import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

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
  'bsbNotify',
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
  'api.vc.bilibili.com',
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

const FORBIDDEN_PATTERNS = [
  { label: 'deleted bsbsb.top domain', regex: /bsbsb\.top/i },
  { label: 'external GitHub raw script URL', regex: /raw\.githubusercontent\.com/i },
  { label: 'external jsDelivr URL', regex: /cdn\.jsdelivr\.net/i },
  { label: 'unrequested account/myinfo tampering', regex: /account\/myinfo/i },
];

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

function extractHostsFromPattern(pattern) {
  const hosts = new Set();
  for (const host of EXPECTED_MITM_HOSTS) {
    const escaped = host.replace(/\./g, '\\.');
    if (pattern.includes(escaped) || pattern.includes(host)) {
      hosts.add(host);
    }
  }
  if (
    pattern.includes('(?:grpc|app)\\.(?:biliapi\\.net|bilibili\\.com|biliapi\\.com)') ||
    pattern.includes('(grpc|app)\\.(biliapi\\.net|bilibili\\.com|biliapi\\.com)')
  ) {
    for (const h of [
      'grpc.biliapi.net',
      'grpc.bilibili.com',
      'grpc.biliapi.com',
      'app.biliapi.net',
      'app.bilibili.com',
      'app.biliapi.com',
    ]) {
      if (EXPECTED_MITM_HOSTS.includes(h)) hosts.add(h);
    }
  }
  if (
    pattern.includes('(?:app|api)\\.(?:bilibili\\.com|biliapi\\.net)') ||
    pattern.includes('(app|api)\\.(bilibili\\.com|biliapi\\.net)')
  ) {
    for (const h of ['app.bilibili.com', 'app.biliapi.net', 'api.bilibili.com', 'api.biliapi.net']) {
      hosts.add(h);
    }
  }
  if (pattern.includes('(?:app|api)\\.bilibili\\.com') || pattern.includes('(app|api)\\.bilibili\\.com')) {
    hosts.add('app.bilibili.com');
    hosts.add('api.bilibili.com');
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
    if (!VALID_PLUGIN_POLICIES.has(parts[2].toUpperCase())) {
      errors.push(`${ctxPrefix}: unsupported plugin rule policy '${parts[2]}'`);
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
  const { checkLocalPaths = true, rootDir = ROOT_DIR } = options;
  const errors = [];
  const relPath = path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath;
  const isLpx = filePath.endsWith('.lpx');
  const { headers, sections } = parsePluginFile(content);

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
  let hasHttpdnsCidrRule = false;
  let hasQuicRejectRule = false;
  for (const entry of ruleLines) {
    const ctxPrefix = `${relPath}:${entry.lineNumber}`;
    errors.push(...validateRuleLine(entry.line, ctxPrefix));
    if (/^DOMAIN\s*,\s*httpdns\.bilivideo\.com\s*,\s*REJECT$/i.test(entry.line)) {
      hasHttpdnsDomainRule = true;
    }
    if (/^IP-CIDR\s*,\s*203\.107\.1\.0\/24\s*,\s*REJECT(?:\s*,\s*no-resolve)?$/i.test(entry.line)) {
      hasHttpdnsCidrRule = true;
    }
    if (/PROTOCOL\s*,\s*QUIC/i.test(entry.line) && /,\s*REJECT$/i.test(entry.line)) {
      hasQuicRejectRule = true;
    }
  }
  if (!hasHttpdnsDomainRule) {
    errors.push(`${relPath}: [Rule] missing HTTPDNS rule for httpdns.bilivideo.com`);
  }
  if (!hasHttpdnsCidrRule) {
    errors.push(`${relPath}: [Rule] missing HTTPDNS IP-CIDR rule for 203.107.1.0/24`);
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
        const cleaned = h.trim();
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

  // 5. Parse [Script]
  const usedArgs = new Set();
  const scriptLines = sections.get('Script') ?? [];
  if (scriptLines.length === 0) {
    errors.push(`${relPath}: [Script] section is empty`);
  }

  for (const entry of scriptLines) {
    const ctxPrefix = `${relPath}:${entry.lineNumber}`;
    const match = /^(http-request|http-response)\s+(\S+)\s+(.+)$/.exec(entry.line);
    if (!match) {
      errors.push(`${ctxPrefix}: invalid [Script] rule syntax`);
      continue;
    }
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

    for (const host of extractHostsFromPattern(pattern)) {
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
    let hasArgumentParam = false;

    for (const param of parts) {
      const eqIdx = param.indexOf('=');
      if (eqIdx <= 0) {
        errors.push(`${ctxPrefix}: malformed [Script] parameter '${param}'`);
        continue;
      }
      const key = param.slice(0, eqIdx).trim();
      const val = param.slice(eqIdx + 1).trim();

      if (key === 'script-path') {
        scriptPathVal = val;
      } else if (key === 'argument') {
        hasArgumentParam = true;
        errors.push(...validateClassicScriptArgument(val, declaredArgs, usedArgs, ctxPrefix));
      } else if (val.includes('${')) {
        errors.push(
          `${ctxPrefix}: invalid-plugin-variable: '\${...}' is not valid in parameter '${key}' of http-request/http-response`
        );
      }
    }

    if (!scriptPathVal) {
      errors.push(`${ctxPrefix}: missing script-path`);
    } else if (checkLocalPaths && !/^https?:\/\//i.test(scriptPathVal)) {
      const relToPlugin = path.resolve(path.dirname(filePath), scriptPathVal);
      const relToRoot = path.resolve(rootDir, scriptPathVal);
      if (!(await fileExists(relToPlugin)) && !(await fileExists(relToRoot))) {
        errors.push(`${ctxPrefix}: local script-path '${scriptPathVal}' does not exist`);
      }
    }

    if (!hasArgumentParam) {
      errors.push(`${ctxPrefix}: missing argument= binding on [Script] rule`);
    }
  }

  for (const argName of declaredArgs) {
    if (!usedArgs.has(argName)) {
      errors.push(`${relPath}: [Argument] '${argName}' is never referenced in [Script]`);
    }
  }

  return errors;
}

async function validatePlugin(filePath) {
  const content = await readFile(filePath, 'utf8');
  return validatePluginContent(content, filePath, { checkLocalPaths: true, rootDir: ROOT_DIR });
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
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.regex.test(content)) {
          errors.push(`${path.relative(ROOT_DIR, file)}: contains forbidden ${rule.label}`);
        }
      }
    }
  }
  return errors;
}

async function main() {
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
    allErrors.push(...(await validatePlugin(pf)));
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
    `Plugin validation PASSED (${pluginFiles.length} plugin files checked, 0 forbidden references).`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
