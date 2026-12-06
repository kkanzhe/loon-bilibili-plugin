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
  'logLevel',
];

const EXPECTED_MITM_HOSTS = [
  'grpc.biliapi.net',
  'app.bilibili.com',
  'api.bilibili.com',
  'api.vc.bilibili.com',
];

const FORBIDDEN_PATTERNS = [
  { label: 'deleted bsbsb.top domain', regex: /bsbsb\.top/i },
  { label: 'external GitHub raw script URL', regex: /raw\.githubusercontent\.com/i },
  { label: 'external jsDelivr URL', regex: /cdn\.jsdelivr\.net/i },
  { label: 'unrequested account/myinfo tampering', regex: /account\/myinfo/i },
];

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

function parsePluginFile(content) {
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
  for (const host of ['grpc.biliapi.net', 'app.bilibili.com', 'api.bilibili.com', 'api.vc.bilibili.com']) {
    const escaped = host.replace(/\./g, '\\.');
    if (pattern.includes(escaped) || pattern.includes(host)) {
      hosts.add(host);
    }
  }
  // Handle shorthand (?:app|api)\.bilibili\.com
  if (pattern.includes('(?:app|api)\\.bilibili\\.com') || pattern.includes('(app|api)\\.bilibili\\.com')) {
    hosts.add('app.bilibili.com');
    hosts.add('api.bilibili.com');
  }
  return hosts;
}

async function validatePlugin(filePath) {
  const errors = [];
  const relPath = path.relative(ROOT_DIR, filePath);
  const isLpx = filePath.endsWith('.lpx');
  const content = await readFile(filePath, 'utf8');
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
    declaredArgs.add(entry.line.slice(0, eqIdx).trim());
  }
  for (const reqArg of REQUIRED_ARGUMENTS) {
    if (!declaredArgs.has(reqArg)) {
      errors.push(`${relPath}: missing required [Argument] '${reqArg}'`);
    }
  }

  // 4. Parse [MitM] / [MITM]
  const mitmHosts = new Set();
  for (const entry of sections.get(mitmKey) ?? []) {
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
    const match = /^(http-request|http-response)\s+(\S+)\s+(.+)$/.exec(entry.line);
    if (!match) {
      errors.push(`${relPath}:${entry.lineNumber}: invalid [Script] rule syntax`);
      continue;
    }
    const pattern = match[2];
    const paramsStr = match[3];

    if (pattern.endsWith(',')) {
      errors.push(`${relPath}:${entry.lineNumber}: URL regex must be separated from script-path by space, not comma`);
    }

    // Compile regex
    try {
      new RegExp(pattern);
    } catch (err) {
      errors.push(`${relPath}:${entry.lineNumber}: invalid URL regex '${pattern}': ${err.message}`);
    }

    // Check hosts covered by MitM
    for (const host of extractHostsFromPattern(pattern)) {
      if (!mitmHosts.has(host)) {
        errors.push(`${relPath}:${entry.lineNumber}: targeted host '${host}' is not covered by [${mitmKey}]`);
      }
    }

    // Check script-path resolves
    const spMatch = /script-path=([^,\s]+)/.exec(paramsStr);
    if (!spMatch) {
      errors.push(`${relPath}:${entry.lineNumber}: missing script-path`);
    } else {
      const scriptPathVal = spMatch[1];
      if (!/^https?:\/\//i.test(scriptPathVal)) {
        const relToPlugin = path.resolve(path.dirname(filePath), scriptPathVal);
        const relToRoot = path.resolve(ROOT_DIR, scriptPathVal);
        if (!(await fileExists(relToPlugin)) && !(await fileExists(relToRoot))) {
          errors.push(`${relPath}:${entry.lineNumber}: local script-path '${scriptPathVal}' does not exist`);
        }
      }
    }

    // Check argument placeholders
    const argPlaceholderRegex = isLpx ? /\$\{([a-zA-Z0-9_]+)\}/g : /\{([a-zA-Z0-9_]+)\}/g;
    let phMatch;
    while ((phMatch = argPlaceholderRegex.exec(paramsStr)) !== null) {
      const argName = phMatch[1];
      usedArgs.add(argName);
      if (!declaredArgs.has(argName)) {
        errors.push(
          `${relPath}:${entry.lineNumber}: placeholder '${phMatch[0]}' has no matching [Argument] entry`
        );
      }
    }
  }

  for (const argName of declaredArgs) {
    if (!usedArgs.has(argName)) {
      errors.push(`${relPath}: [Argument] '${argName}' is never referenced in [Script]`);
    }
  }

  return errors;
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
