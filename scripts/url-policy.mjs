export const DEFAULT_PUBLIC_BASE_URL =
  'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist';

export const ALLOWED_OWN_REPO_PATH_PREFIX = '/kkanzhe/loon-bilibili-plugin/';
export const MAX_DECODE_ROUNDS = 6;

function isUnsafeDecodedSegment(seg) {
  if (seg.includes('/') || seg.includes('\\')) return true;
  if (seg === '.' || seg === '..') return true;
  const beforeMatrix = seg.split(';', 1)[0];
  if (beforeMatrix === '.' || beforeMatrix === '..') return true;
  return false;
}

/**
 * Checks a single `/` path segment with strict fixed-point percent-decoding convergence:
 * - Rejects any `/` or `\` (literal or decoded at any round, including %2f / %5c / %252f / %255c).
 * - Rejects `.` and `..` (and matrix-param forms like `..;` / `.;`) before and after every decode round.
 * - Performs up to MAX_DECODE_ROUNDS (6) decode rounds; if decoding throws or a post-loop decode
 *   still changes the string (non-convergent / 7+ layers of encoding), strictly rejects it.
 */
function isUnsafePathSegment(rawSeg) {
  let current = rawSeg;
  if (isUnsafeDecodedSegment(current)) {
    return true;
  }

  let converged = false;
  for (let round = 1; round <= MAX_DECODE_ROUNDS; round += 1) {
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded === current) {
      converged = true;
      break;
    }
    current = decoded;
    if (isUnsafeDecodedSegment(current)) {
      return true;
    }
  }

  if (!converged) {
    // Verify strict fixed-point convergence after the final round
    try {
      const next = decodeURIComponent(current);
      if (next !== current) {
        return true;
      }
    } catch {
      return true;
    }
  }

  return false;
}

export function hasUnsafePathTraversal(rawPath) {
  if (typeof rawPath !== 'string') return true;
  if (rawPath.includes('\\')) return true;

  for (const seg of rawPath.split('/')) {
    if (isUnsafePathSegment(seg)) {
      return true;
    }
  }
  return false;
}

const FORBIDDEN_RAW_URL_CHARS = /[\u0000-\u001f\u007f\s"'`<>\\,]/;

/**
 * Parses and strictly validates an HTTPS URL without credentials, query, fragment,
 * empty triple-slash authority (`https:///`), bare commas, quotes, control chars,
 * or encoded/raw path traversal.
 * Returns canonical `{ parsed, normalized }` where `normalized` uses lowercased origin
 * (with default `:443` stripped) and normalized pathname.
 */
export function parseStrictHttpsUrl(rawValue, options = {}) {
  const { stripTrailingSlash = false } = options;
  if (typeof rawValue !== 'string') return null;

  const trimmed = rawValue.trim();
  if (!trimmed || FORBIDDEN_RAW_URL_CHARS.test(trimmed)) return null;
  if (trimmed.includes('@') || trimmed.includes('?') || trimmed.includes('#')) return null;

  // Reject empty/triple-slash authority (`https:///foo`) BEFORE WHATWG URL parsing coerces it.
  const rawMatch = /^https:\/\/([^/?#\\]+)(\/.*)?$/i.exec(trimmed);
  if (!rawMatch) return null;
  const rawAuthority = rawMatch[1];
  const rawPath = rawMatch[2] ?? '';
  if (!rawAuthority || rawAuthority.includes('@')) return null;

  if (rawPath && hasUnsafePathTraversal(rawPath)) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }

  // Ensure the raw authority matches the parsed host (allowing only case differences and default :443).
  const lowerAuth = rawAuthority.toLowerCase();
  const parsedHostLower = parsed.host.toLowerCase();
  const defaultPortHost = `${parsed.hostname.toLowerCase()}:443`;
  if (lowerAuth !== parsedHostLower && !(parsed.port === '' && lowerAuth === defaultPortHost)) {
    return null;
  }

  if (hasUnsafePathTraversal(parsed.pathname)) {
    return null;
  }

  const normalizedPathname = stripTrailingSlash
    ? parsed.pathname.replace(/\/+$/, '')
    : parsed.pathname;
  const normalized = `${parsed.origin}${normalizedPathname}`;

  return { parsed, normalized };
}

export function normalizeStrictHttpsBaseUrl(rawValue) {
  const res = parseStrictHttpsUrl(rawValue, { stripTrailingSlash: true });
  return res ? res.normalized : null;
}

export function normalizeAndValidateHttpsBaseUrl(rawValue) {
  if (typeof rawValue !== 'string') {
    throw new Error('Missing --base-url value.');
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new Error('Empty --base-url value.');
  }
  if (trimmed.includes(',')) {
    throw new Error(
      `Invalid --base-url value (bare comma ',' is forbidden; percent-encode as %2C): ${rawValue}`
    );
  }
  if (/[\u0000-\u001f\u007f\s"'`]/.test(trimmed)) {
    throw new Error(
      `Invalid --base-url value (whitespace, quotes, or control characters forbidden): ${rawValue}`
    );
  }
  const normalized = normalizeStrictHttpsBaseUrl(trimmed);
  if (!normalized) {
    throw new Error(
      `Invalid --base-url value (strict HTTPS base URL without credentials, query, fragment, empty host, or path traversal required): ${rawValue}`
    );
  }
  return normalized;
}

export function isAllowedOwnGithubRawUrl(rawUrl) {
  const res = parseStrictHttpsUrl(rawUrl, { stripTrailingSlash: false });
  if (!res) return false;
  const { parsed } = res;
  if (parsed.hostname.toLowerCase() !== 'raw.githubusercontent.com' || parsed.port !== '') {
    return false;
  }
  if (!parsed.pathname.startsWith(ALLOWED_OWN_REPO_PATH_PREFIX)) {
    return false;
  }
  const rest = parsed.pathname.slice(ALLOWED_OWN_REPO_PATH_PREFIX.length);
  return rest.length > 0;
}
