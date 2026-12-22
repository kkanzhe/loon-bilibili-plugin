import { DEFAULT_BSB_CATEGORIES } from '../sponsorblock/categories.js';
import type { LoonHttpClientOptions } from './types.js';

export type LogLevel = 'off' | 'error' | 'warn' | 'info' | 'debug';

export type CdnPreference = 'auto' | 'ali' | 'cos' | 'hw' | 'bos' | 'aliov' | 'cosov';

export interface PluginConfig {
  removeSplashAd: boolean;
  removeTeenagerPopup: boolean;
  removeFeedAd: boolean;
  removePauseAd: boolean;
  removeCommentAd: boolean;
  enableSponsorBlock: boolean;
  bsbServer: string;
  bsbCategories: string[];
  bsbDanmakuHint: boolean;
  bsbReturnJump: boolean;
  bsbNotify: boolean;
  enableCdnOptimize: boolean;
  cdnPreference: CdnPreference;
  cdnCacheTtlMinutes: number;
  logLevel: LogLevel;
}

export const DEFAULT_BSB_SERVER = 'https://bsb.mugendaimewtype.com';

export const DEFAULT_CONFIG: PluginConfig = {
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
  cdnPreference: 'auto',
  cdnCacheTtlMinutes: 30,
  logLevel: 'warn',
};

const KNOWN_KEYS = new Set<string>([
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
]);

const LOG_PRIORITY: Record<LogLevel, number> = {
  off: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

function isTemplatePlaceholder(value: string): boolean {
  const trimmed = value.trim();
  return (
    (trimmed.startsWith('${') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}') && !trimmed.includes(':') && !trimmed.includes('='))
  );
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return fallback;
  }
  if (typeof value === 'string') {
    const cleaned = stripQuotes(value);
    if (!cleaned || isTemplatePlaceholder(cleaned)) return fallback;
    const lower = cleaned.toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
    if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  }
  return fallback;
}

function parseString(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = stripQuotes(value);
  if (!cleaned || isTemplatePlaceholder(cleaned)) return fallback;
  return cleaned;
}

function parseLogLevel(value: unknown, fallback: LogLevel): LogLevel {
  const s = parseString(value, fallback).toLowerCase();
  if (s === 'off' || s === 'error' || s === 'warn' || s === 'info' || s === 'debug') {
    return s;
  }
  return fallback;
}

function parseCdnPreference(value: unknown, fallback: CdnPreference): CdnPreference {
  const s = parseString(value, fallback).toLowerCase();
  if (
    s === 'auto' ||
    s === 'ali' ||
    s === 'cos' ||
    s === 'hw' ||
    s === 'bos' ||
    s === 'aliov' ||
    s === 'cosov'
  ) {
    return s;
  }
  return fallback;
}

function parseCdnCacheTtlMinutes(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.floor(value);
    if (rounded >= 1 && rounded <= 1440) return rounded;
    return fallback;
  }
  if (typeof value === 'string') {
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

export function parseCategories(value: unknown, fallback: string[] = DEFAULT_CONFIG.bsbCategories): string[] {
  if (Array.isArray(value)) {
    const cleaned = value
      .map((item) => (typeof item === 'string' ? stripQuotes(item) : ''))
      .filter((item) => item.length > 0 && !isTemplatePlaceholder(item));
    return cleaned.length > 0 ? cleaned : [...fallback];
  }
  if (typeof value === 'string') {
    const cleaned = stripQuotes(value);
    if (!cleaned || isTemplatePlaceholder(cleaned)) return [...fallback];
    // Handle JSON array string if passed
    if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
      try {
        const parsed: unknown = JSON.parse(cleaned);
        if (Array.isArray(parsed)) {
          return parseCategories(parsed, fallback);
        }
      } catch {
        // Fall through to comma splitting
      }
    }
    const items = cleaned
      .split(',')
      .map((part) => stripQuotes(part))
      .filter((part) => part.length > 0 && !isTemplatePlaceholder(part));
    return items.length > 0 ? items : [...fallback];
  }
  return [...fallback];
}

function safeDecodeURIComponent(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function parseObjectLikeString(input: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let body = input.trim();
  if (body.startsWith('{') && body.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Loon 3.5.1 may pass unquoted brace notation: {k:v,k2:v2}
    }
    body = body.slice(1, -1).trim();
  }

  if (!body) return out;

  // Split only before another key followed by ':' or '=' so commas inside bsbCategories stay intact.
  const knownPattern = Array.from(KNOWN_KEYS).join('|');
  const splitRegex = new RegExp(`,(?=\\s*(?:"(?:${knownPattern})"|'(?:${knownPattern})'|(?:${knownPattern})|[a-zA-Z_][a-zA-Z0-9_]*)\\s*[:=])`);
  const parts = body.split(splitRegex);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    const eqIdx = trimmed.indexOf('=');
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

function parseKeyValueString(input: string): Record<string, unknown> {
  let body = input.trim();
  if (body.startsWith('[') && body.endsWith(']')) {
    body = body.slice(1, -1).trim();
  }
  if (!body) return {};
  if (body.startsWith('{') && body.endsWith('}')) {
    return parseObjectLikeString(body);
  }
  const out: Record<string, unknown> = {};
  if (body.includes('&')) {
    for (const pair of body.split('&')) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = stripQuotes(safeDecodeURIComponent(pair.slice(0, eqIdx)));
      const val = stripQuotes(safeDecodeURIComponent(pair.slice(eqIdx + 1)));
      if (key) out[key] = val;
    }
    return out;
  }
  if (body.includes('=') || body.includes(':')) {
    return parseObjectLikeString(body);
  }
  return out;
}

export function parseArguments(raw: unknown): PluginConfig {
  let map: Record<string, unknown> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    map = raw as Record<string, unknown>;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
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
    logLevel: parseLogLevel(map.logLevel, DEFAULT_CONFIG.logLevel),
  };
}

export interface Logger {
  debug(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
}

export function createLogger(level: LogLevel, prefix = 'BiliPurify'): Logger {
  const threshold = LOG_PRIORITY[level] ?? LOG_PRIORITY.warn;
  const emit = (msgLevel: Exclude<LogLevel, 'off'>, message: string, detail?: unknown): void => {
    if (LOG_PRIORITY[msgLevel] > threshold) return;
    const tag = `[${prefix}][${msgLevel.toUpperCase()}]`;
    if (detail !== undefined) {
      const rendered = detail instanceof Error ? `${detail.name}: ${detail.message}` : String(detail);
      console.log(`${tag} ${message} ${rendered}`);
    } else {
      console.log(`${tag} ${message}`);
    }
  };
  return {
    debug: (m, d) => emit('debug', m, d),
    info: (m, d) => emit('info', m, d),
    warn: (m, d) => emit('warn', m, d),
    error: (m, d) => emit('error', m, d),
  };
}

export function isLoonRuntime(): boolean {
  return typeof $loon !== 'undefined';
}

export function getHttpTimeoutValue(timeoutMs = 3000): number {
  // Loon expects milliseconds; Surge expects seconds.
  return isLoonRuntime() ? timeoutMs : Math.max(1, Math.ceil(timeoutMs / 1000));
}

export interface HttpGetResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  error?: string;
}

export interface HttpGetOptions {
  /** Maps to Loon's `'auto-redirect'` option (Loon Build 660+ defaults to `true`) */
  autoRedirect?: boolean;
}

export function normalizeHttpStatus(rawStatus: unknown, rawStatusCode?: unknown): number {
  for (const candidate of [rawStatus, rawStatusCode]) {
    if (
      typeof candidate === 'number' &&
      Number.isFinite(candidate) &&
      Number.isInteger(candidate) &&
      candidate >= 0
    ) {
      return candidate;
    }
    if (typeof candidate === 'string') {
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

export function httpGet(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 3000,
  extraOptions?: HttpGetOptions
): Promise<HttpGetResult> {
  return new Promise((resolve) => {
    if (typeof $httpClient === 'undefined' || typeof $httpClient.get !== 'function') {
      resolve({ status: 0, headers: {}, body: '', error: '$httpClient is unavailable' });
      return;
    }
    const opts: LoonHttpClientOptions = {
      url,
      headers,
      timeout: getHttpTimeoutValue(timeoutMs),
    };
    if (extraOptions?.autoRedirect !== undefined) {
      opts['auto-redirect'] = extraOptions.autoRedirect;
    }
    const timers = globalThis as unknown as {
      setTimeout?: (handler: () => void, timeout?: number) => unknown;
      clearTimeout?: (handle: unknown) => void;
    };
    let settled = false;
    let timer: unknown;
    const finish = (result: HttpGetResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined && typeof timers.clearTimeout === 'function') {
        try {
          timers.clearTimeout(timer);
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    if (typeof timers.setTimeout === 'function' && timeoutMs > 0) {
      try {
        timer = timers.setTimeout(() => {
          finish({
            status: 0,
            headers: {},
            body: '',
            error: `HTTP request timed out after ${timeoutMs}ms`,
          });
        }, timeoutMs + 50);
      } catch {
        timer = undefined;
      }
    }

    try {
      $httpClient.get(opts, (error, response, data) => {
        const normalizedStatus = normalizeHttpStatus(response?.status, response?.statusCode);
        if (error) {
          finish({
            status: normalizedStatus,
            headers: response?.headers ?? {},
            body: typeof data === 'string' ? data : '',
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        finish({
          status: normalizedStatus,
          headers: response?.headers ?? {},
          body: typeof data === 'string' ? data : '',
        });
      });
    } catch (err) {
      finish({
        status: 0,
        headers: {},
        body: '',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export function storeRead(key: string): string | null {
  try {
    if (typeof $persistentStore === 'undefined' || typeof $persistentStore.read !== 'function') {
      return null;
    }
    const val = $persistentStore.read(key);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

export function storeWrite(key: string, value: string): boolean {
  try {
    if (typeof $persistentStore === 'undefined' || typeof $persistentStore.write !== 'function') {
      return false;
    }
    return Boolean($persistentStore.write(value, key));
  } catch {
    return false;
  }
}

export function storeDelete(key: string): boolean {
  try {
    if (typeof $persistentStore === 'undefined' || typeof $persistentStore.write !== 'function') {
      return false;
    }
    return Boolean($persistentStore.write(null, key));
  } catch {
    return false;
  }
}

export function notify(title: string, subtitle: string, content: string): boolean {
  try {
    if (typeof $notification === 'undefined' || typeof $notification.post !== 'function') {
      return false;
    }
    $notification.post(title, subtitle, content);
    return true;
  } catch {
    return false;
  }
}

export function safeDone(result?: Record<string, unknown>): void {
  if (typeof $done === 'function') {
    $done(result ?? {});
  }
}
