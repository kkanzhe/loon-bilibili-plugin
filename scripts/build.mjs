import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PLUGIN_DIR = path.join(ROOT_DIR, 'plugin');

export const DEFAULT_PUBLIC_BASE_URL =
  'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist';

function hasUnsafeUrlPath(rawPath) {
  if (/\\|%5c|%2f/i.test(rawPath)) return true;
  let current = rawPath;
  for (let round = 0; round < 6; round += 1) {
    for (const seg of current.split('/')) {
      const base = seg.split(';', 1)[0];
      if (seg === '.' || seg === '..' || base === '.' || base === '..') {
        return true;
      }
    }
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded === current) break;
    current = decoded;
  }
  return false;
}

export function normalizeAndValidateHttpsBaseUrl(rawValue) {
  if (typeof rawValue !== 'string') {
    throw new Error('Missing --base-url value.');
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new Error('Empty --base-url value.');
  }
  if (/[\s\\]/.test(trimmed)) {
    throw new Error(`Invalid --base-url value (whitespace or backslash forbidden): ${rawValue}`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --base-url URL: ${rawValue}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Invalid --base-url protocol (HTTPS required): ${rawValue}`);
  }
  if (parsed.username || parsed.password || trimmed.includes('@')) {
    throw new Error(`Invalid --base-url value (credentials/userinfo forbidden): ${rawValue}`);
  }
  if (parsed.search || parsed.hash || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`Invalid --base-url value (query string and fragment forbidden): ${rawValue}`);
  }
  const rawPathMatch = /^https:\/\/[^/?#]+(\/.*)?$/i.exec(trimmed);
  const rawPath = rawPathMatch?.[1] ?? '';
  if (rawPath && hasUnsafeUrlPath(rawPath)) {
    throw new Error(`Invalid --base-url path (traversal segment forbidden): ${rawValue}`);
  }
  return trimmed.replace(/\/+$/, '');
}

export function parseCliArgs(argv) {
  let baseUrl = DEFAULT_PUBLIC_BASE_URL;
  let explicitBaseUrl = false;
  let localMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local') {
      localMode = true;
    } else if (arg === '--base-url') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('Missing value for --base-url.');
      }
      baseUrl = argv[i + 1];
      explicitBaseUrl = true;
      i += 1;
    } else if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length);
      explicitBaseUrl = true;
    }
  }

  if (localMode && explicitBaseUrl) {
    throw new Error('Cannot combine --local and --base-url.');
  }
  if (localMode) {
    return { baseUrl: '' };
  }

  return { baseUrl: normalizeAndValidateHttpsBaseUrl(baseUrl) };
}

const BANNER = `/*
 * Bilibili Purify & SponsorBlock for Loon
 * License: MIT
 * Built from TypeScript clean-room implementation.
 */`;

const ARGUMENTS_BLOCK = [
  'removeSplashAd = switch, true, tag = 移除开屏广告, desc = 移除 B 站开屏广告（HTTP JSON 与 gRPC）',
  'removeTeenagerPopup = switch, true, tag = 移除青少年模式弹窗, desc = 移除 B 站青少年模式弹窗提醒',
  'removeFeedAd = switch, true, tag = 移除主页流与动态广告, desc = 移除推荐流、竖屏 Story、热门与动态中的商业广告卡片',
  'removePauseAd = switch, true, tag = 移除视频暂停与播放页广告, desc = 移除播放暂停广告、播完页广告、播放页商业推荐与商业弹幕浮层',
  'removeCommentAd = switch, true, tag = 移除评论区上方与置顶广告, desc = 移除评论区上方横幅广告、商业置顶卡片与商业置顶评论',
  'enableSponsorBlock = switch, true, tag = 启用空降助手, desc = 接入空降助手服务，在进度条标记高能跳过片段',
  'bsbServer = input, "https://bsb.mugendaimewtype.com", tag = 空降助手服务地址, desc = BilibiliSponsorBlock 服务地址，默认社区公共节点',
  'bsbCategories = select, "sponsor,selfpromo,intro,outro,interaction,preview", "sponsor,selfpromo", "sponsor", tag = 空降助手跳过类别, desc = 需要跳过标记的片段类别（逗号分隔）',
  'bsbDanmakuHint = switch, true, tag = 空降助手弹幕提示与直达, desc = 在片段起始位置注入大号高亮彩色可点击空降弹幕',
  'bsbReturnJump = switch, false, tag = 片段结束点手动回跳弹幕, desc = 片段结束点添加手动回看弹幕（默认关闭；防误跳手动回看，非自动跳过）',
  'bsbNotify = switch, true, tag = 空降命中系统通知, desc = 检测到空降片段时发送系统通知提示（同一视频 2 分钟内仅提示一次）',
  'enableCdnOptimize = switch, true, tag = 启用 B 站 CDN 优选, desc = 自动测速优选低延迟官方 UPOS 镜像节点并降权 PCDN/MCDN，保留原节点兜底',
  'cdnPreference = select, "auto", "ali", "cos", "hw", "bos", "aliov", "cosov", tag = CDN 优选模式, desc = auto 自动并发测速优选；也可手动指定阿里/腾讯/华为/百度/海外镜像节点',
  'cdnCacheTtl = select, "30", "15", "60", "180", tag = CDN 测速缓存时长(分钟), desc = 自动测速结果本地缓存有效期，避免每次起播重复测速',
  'logLevel = select, "warn", "info", "debug", "error", "off", tag = 日志等级, desc = 调试日志输出级别',
].join('\n');

const RULE_BLOCK = [
  'DOMAIN, ad.bilibili.com, REJECT',
  'DOMAIN, cm.bilibili.com, REJECT',
  'DOMAIN, httpdns.bilivideo.com, REJECT',
  'URL-REGEX, ^https?:\\/\\/(?:app\\.(?:bilibili\\.com|biliapi\\.net|biliapi\\.com)|api\\.(?:bilibili\\.com|biliapi\\.net))\\/x\\/resource\\/ip(?:\\?.*)?$, REJECT',
  'AND,((DOMAIN-SUFFIX,chat.bilibili.com),(DOMAIN-KEYWORD,stun)),REJECT',
  'AND,((DOMAIN-SUFFIX,chat.bilibili.com),(DOMAIN-KEYWORD,tracker)),REJECT',
  'AND,((DOMAIN-SUFFIX,chat.bilibili.com),(DOMAIN-KEYWORD,p2p)),REJECT',
  'AND,((DOMAIN-SUFFIX,biliapi.net),(PROTOCOL,QUIC)),REJECT',
  'AND,((DOMAIN-SUFFIX,biliapi.net),(DEST-PORT,443),(PROTOCOL,UDP)),REJECT',
  'AND,((DOMAIN-SUFFIX,bilibili.com),(PROTOCOL,QUIC)),REJECT',
  'AND,((DOMAIN-SUFFIX,bilibili.com),(DEST-PORT,443),(PROTOCOL,UDP)),REJECT',
  'AND,((DOMAIN-SUFFIX,biliapi.com),(PROTOCOL,QUIC)),REJECT',
  'AND,((DOMAIN-SUFFIX,biliapi.com),(DEST-PORT,443),(PROTOCOL,UDP)),REJECT',
].join('\n');

const MITM_HOSTNAMES =
  'grpc.biliapi.net, grpc.bilibili.com, app.bilibili.com, app.biliapi.net, app.biliapi.com, api.bilibili.com, api.biliapi.net';

const GRPC_HOST_PATTERN =
  '(?:grpc\\.(?:biliapi\\.net|bilibili\\.com)|app\\.(?:bilibili\\.com|biliapi\\.net|biliapi\\.com))';
const JSON_HOST_PATTERN = '(?:app|api)\\.(?:bilibili\\.com|biliapi\\.net)';

const SCRIPT_DEFINITIONS = [
  {
    type: 'http-request',
    pattern: `^https:\\/\\/${GRPC_HOST_PATTERN}\\/bilibili\\.(?:app\\.(?:viewunite|view)\\.v1\\.View\\/ViewProgress|community\\.service\\.dm\\.v1\\.DM\\/DmSegMobile)(?:\\?.*)?$`,
    scriptFile: 'bilibili.request.js',
    requiresBody: true,
    binaryBodyMode: true,
    timeout: 10,
    tag: 'Bilibili-SponsorBlock-Prefetch',
    args: ['enableSponsorBlock', 'bsbServer', 'bsbCategories', 'bsbDanmakuHint', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${GRPC_HOST_PATTERN}\\/bilibili\\.app\\.interface\\.v1\\.Teenagers\\/ModeStatus(?:\\?.*)?$`,
    scriptFile: 'bilibili.response.js',
    requiresBody: true,
    binaryBodyMode: true,
    timeout: 10,
    tag: 'Bilibili-gRPC-Teenager',
    args: ['removeTeenagerPopup', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${GRPC_HOST_PATTERN}\\/bilibili\\.app\\.splash\\.v1\\.Splash\\/List(?:\\?.*)?$`,
    scriptFile: 'bilibili.response.js',
    requiresBody: true,
    binaryBodyMode: true,
    timeout: 10,
    tag: 'Bilibili-gRPC-Splash',
    args: ['removeSplashAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${GRPC_HOST_PATTERN}\\/bilibili\\.app\\.(?:show\\.(?:popular\\.)?v1\\.Popular\\/Index|dynamic\\.v2\\.Dynamic\\/(?:DynAll|DynVideo))(?:\\?.*)?$`,
    scriptFile: 'bilibili.response.js',
    requiresBody: true,
    binaryBodyMode: true,
    timeout: 10,
    tag: 'Bilibili-gRPC-Feed',
    args: ['removeFeedAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${GRPC_HOST_PATTERN}\\/bilibili\\.(?:app\\.(?:viewunite\\.v1\\.View\\/(?:PlayPause|ViewEndPage|View|AIRelateAsync|RelatesFeed)|view\\.v1\\.View\\/(?:TFInfo|View|RelatesFeed)|playerunite\\.v1\\.Player\\/PlayViewUnite|playurl\\.v1\\.PlayURL\\/PlayView)|pgc\\.gateway\\.player\\.v2\\.PlayURL\\/PlayView|community\\.service\\.dm\\.v1\\.DM\\/DmView)(?:\\?.*)?$`,
    scriptFile: 'bilibili.response.js',
    requiresBody: true,
    binaryBodyMode: true,
    timeout: 10,
    tag: 'Bilibili-gRPC-Player',
    args: ['removePauseAd', 'enableCdnOptimize', 'cdnPreference', 'cdnCacheTtl', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${GRPC_HOST_PATTERN}\\/bilibili\\.main\\.community\\.reply\\.v1\\.Reply\\/MainList(?:\\?.*)?$`,
    scriptFile: 'bilibili.response.js',
    requiresBody: true,
    binaryBodyMode: true,
    timeout: 10,
    tag: 'Bilibili-gRPC-Comment',
    args: ['removeCommentAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${GRPC_HOST_PATTERN}\\/bilibili\\.(?:app\\.(?:viewunite|view)\\.v1\\.View\\/ViewProgress|community\\.service\\.dm\\.v1\\.DM\\/DmSegMobile)(?:\\?.*)?$`,
    scriptFile: 'bilibili.response.js',
    requiresBody: true,
    binaryBodyMode: true,
    timeout: 10,
    tag: 'Bilibili-gRPC-SponsorBlock',
    args: ['enableSponsorBlock', 'bsbServer', 'bsbCategories', 'bsbDanmakuHint', 'bsbReturnJump', 'bsbNotify', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${JSON_HOST_PATTERN}\\/x\\/v2\\/account\\/(?:mode\\/status|teenagers\\/status)(?:\\?.*)?$`,
    scriptFile: 'bilibili.json.js',
    requiresBody: true,
    binaryBodyMode: false,
    timeout: 10,
    tag: 'Bilibili-JSON-Teenager',
    args: ['removeTeenagerPopup', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${JSON_HOST_PATTERN}\\/x\\/v2\\/splash\\/(?:list|show|brand\\/list|event\\/list2)(?:\\?.*)?$`,
    scriptFile: 'bilibili.json.js',
    requiresBody: true,
    binaryBodyMode: false,
    timeout: 10,
    tag: 'Bilibili-JSON-Splash',
    args: ['removeSplashAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${JSON_HOST_PATTERN}\\/x\\/v2\\/feed\\/index(?:\\/story)?(?:\\?.*)?$`,
    scriptFile: 'bilibili.json.js',
    requiresBody: true,
    binaryBodyMode: false,
    timeout: 10,
    tag: 'Bilibili-JSON-Feed',
    args: ['removeFeedAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${JSON_HOST_PATTERN}\\/(?:pgc\\/(?:page\\/channel|activity\\/deliver\\/material\\/receive)|ogv\\/page\\/v2\\/(?:bangumi|cinema)|x\\/(?:vip\\/ads\\/materials|resource\\/top\\/activity))(?:\\?.*)?$`,
    scriptFile: 'bilibili.json.js',
    requiresBody: true,
    binaryBodyMode: false,
    timeout: 10,
    tag: 'Bilibili-JSON-PGC-Promo',
    args: ['removeFeedAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${JSON_HOST_PATTERN}\\/pgc\\/view\\/v2\\/app\\/season(?:\\?.*)?$`,
    scriptFile: 'bilibili.json.js',
    requiresBody: true,
    binaryBodyMode: false,
    timeout: 10,
    tag: 'Bilibili-JSON-PGC-Season',
    args: ['removePauseAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${JSON_HOST_PATTERN}\\/x\\/v2\\/reply(?:\\/main)?(?:\\?.*)?$`,
    scriptFile: 'bilibili.json.js',
    requiresBody: true,
    binaryBodyMode: false,
    timeout: 10,
    tag: 'Bilibili-JSON-Comment',
    args: ['removeCommentAd', 'logLevel'],
  },
  {
    type: 'http-response',
    pattern: `^https:\\/\\/${JSON_HOST_PATTERN}\\/(?:x\\/player\\/(?:wbi\\/)?playurl|pgc\\/player\\/(?:web|api)\\/playurl)(?:\\?.*)?$`,
    scriptFile: 'bilibili.json.js',
    requiresBody: true,
    binaryBodyMode: false,
    timeout: 10,
    tag: 'Bilibili-JSON-PlayURL-CDN',
    args: ['enableCdnOptimize', 'cdnPreference', 'cdnCacheTtl', 'logLevel'],
  },
];

function resolveScriptPath(scriptFile, scriptPrefix) {
  if (!scriptPrefix) return scriptFile;
  return `${scriptPrefix.replace(/\/+$/, '')}/${scriptFile}`;
}

function renderScriptLine(def, format, scriptPrefix) {
  const scriptPath = resolveScriptPath(def.scriptFile, scriptPrefix);
  const params = [
    `script-path=${scriptPath}`,
    `requires-body=${def.requiresBody ? 'true' : 'false'}`,
  ];
  if (def.binaryBodyMode) {
    params.push('binary-body-mode=true');
  }
  params.push(`timeout=${def.timeout}`);
  params.push(`tag=${def.tag}`);

  if (format === 'lpx') {
    const argBody = def.args.join(',');
    params.push(`argument={${argBody}}`);
  } else {
    const argBody = def.args.map((key) => `${key}={${key}}`).join('&');
    params.push(`argument=[${argBody}]`);
  }

  return `${def.type} ${def.pattern} ${params.join(', ')}`;
}

export function generatePluginContent(format, scriptPrefix) {
  const isLpx = format === 'lpx';
  const headers = [
    '#!name = 哔哩哔哩净化与空降助手',
    '#!desc = 移除开屏广告、青少年模式弹窗、主页流与动态广告、视频暂停与播放页广告、评论区上方与置顶广告，集成空降助手（SponsorBlock）与 B 站 CDN 自动测速优选。',
    '#!openUrl = https://www.bilibili.com',
    '#!homepage = https://github.com/kkanzhe/loon-bilibili-plugin',
    '#!author = loon-bilibili-plugin (MIT)',
    '#!tag = 去广告, 哔哩哔哩, 空降助手, CDN优选',
    '#!system = iOS, iPadOS',
  ];
  if (isLpx) {
    headers.push('#!system_version = 15');
    headers.push('#!loon_version = 3.5.1(992)');
  }

  const scripts = SCRIPT_DEFINITIONS.map((def) => renderScriptLine(def, format, scriptPrefix)).join('\n');
  const mitmSection = isLpx ? '[MitM]' : '[MITM]';

  return [
    headers.join('\n'),
    '',
    '[Argument]',
    ARGUMENTS_BLOCK,
    '',
    '[Rule]',
    RULE_BLOCK,
    '',
    '[Script]',
    scripts,
    '',
    mitmSection,
    `hostname = ${MITM_HOSTNAMES}`,
    '',
  ].join('\n');
}

async function bundleScripts() {
  await mkdir(DIST_DIR, { recursive: true });
  await mkdir(PLUGIN_DIR, { recursive: true });

  const entries = [
    {
      in: path.join(ROOT_DIR, 'src/entries/bilibili.request.ts'),
      out: path.join(DIST_DIR, 'bilibili.request.js'),
    },
    {
      in: path.join(ROOT_DIR, 'src/entries/bilibili.response.ts'),
      out: path.join(DIST_DIR, 'bilibili.response.js'),
    },
    {
      in: path.join(ROOT_DIR, 'src/entries/bilibili.json.ts'),
      out: path.join(DIST_DIR, 'bilibili.json.js'),
    },
  ];

  for (const entry of entries) {
    await build({
      entryPoints: [entry.in],
      outfile: entry.out,
      bundle: true,
      format: 'iife',
      target: 'es2020',
      charset: 'utf8',
      minify: false,
      sourcemap: false,
      banner: { js: BANNER },
      legalComments: 'none',
    });
  }
}

async function main() {
  const { baseUrl } = parseCliArgs(process.argv.slice(2));
  await bundleScripts();

  const pluginPrefix = baseUrl || 'dist';
  const distPrefix = baseUrl || '';

  const pluginLpx = generatePluginContent('lpx', pluginPrefix);
  const pluginLegacy = generatePluginContent('plugin', pluginPrefix);
  const distLpx = generatePluginContent('lpx', distPrefix);
  const distLegacy = generatePluginContent('plugin', distPrefix);

  await Promise.all([
    writeFile(path.join(PLUGIN_DIR, 'bilibili-purify.lpx'), pluginLpx, 'utf8'),
    writeFile(path.join(PLUGIN_DIR, 'bilibili-purify.plugin'), pluginLegacy, 'utf8'),
    writeFile(path.join(DIST_DIR, 'bilibili-purify.lpx'), distLpx, 'utf8'),
    writeFile(path.join(DIST_DIR, 'bilibili-purify.plugin'), distLegacy, 'utf8'),
  ]);

  console.log(
    `Built bundles and plugins successfully (${baseUrl ? `remote base URL: ${baseUrl}` : 'local mode'}).`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
