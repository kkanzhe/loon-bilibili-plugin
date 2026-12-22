import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error JS ESM validator module
import { extractHostsFromPattern, findForbiddenReferencesInContent, hasUnsafePathTraversal, isAllowedOwnGithubRawUrl, parseValidatorCliArgs, validateClassicScriptArgument, validatePluginContent, validateRuleLine } from '../scripts/validate-plugin.mjs';
// @ts-expect-error JS ESM build module
import { generatePluginContent, normalizeAndValidateHttpsBaseUrl, parseCliArgs } from '../scripts/build.mjs';

const ROOT_DIR = path.resolve(process.cwd());
const EXPECTED_PUBLIC_BASE_URL =
  'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist';

describe('Plugin validator (validate-plugin.mjs) positive & negative cases', () => {
  it('accepts all 4 generated plugin artifacts (.lpx and .plugin in plugin/ and dist/)', async () => {
    const files = [
      path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'),
      path.join(ROOT_DIR, 'plugin/bilibili-purify.plugin'),
      path.join(ROOT_DIR, 'dist/bilibili-purify.lpx'),
      path.join(ROOT_DIR, 'dist/bilibili-purify.plugin'),
    ];

    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      const errors = await validatePluginContent(content, filePath, {
        checkLocalPaths: true,
        rootDir: ROOT_DIR,
      });
      expect(errors, `Expected 0 validation errors for ${filePath}`).toEqual([]);
      expect(content).toContain(`script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js`);
      expect(content).toContain(`script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.response.js`);
      expect(content).toContain(`script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`);
      expect(content).toContain(
        'bsbCategories = select, "sponsor,selfpromo,intro,outro,interaction,preview", "sponsor,selfpromo", "sponsor"'
      );
      expect(content).toContain('bsbReturnJump = switch, false,');
      expect(content).toContain('enableCdnOptimize = switch, true,');
      expect(content).toContain(
        'cdnPreference = select, "auto", "ali", "cos", "hw", "bos", "aliov", "cosov"'
      );
      expect(content).toContain('cdnCacheTtl = select, "30", "15", "60", "180"');
      if (filePath.endsWith('.lpx')) {
        expect(content).toContain(
          'argument={enableSponsorBlock,bsbServer,bsbCategories,bsbDanmakuHint,bsbReturnJump,bsbNotify,logLevel}'
        );
        expect(content).toContain(
          'argument={removePauseAd,enableCdnOptimize,cdnPreference,cdnCacheTtl,logLevel}'
        );
        expect(content).toContain(
          'argument={enableCdnOptimize,cdnPreference,cdnCacheTtl,logLevel}'
        );
      } else {
        expect(content).toContain(
          'argument=[enableSponsorBlock={enableSponsorBlock}&bsbServer={bsbServer}&bsbCategories={bsbCategories}&bsbDanmakuHint={bsbDanmakuHint}&bsbReturnJump={bsbReturnJump}&bsbNotify={bsbNotify}&logLevel={logLevel}]'
        );
        expect(content).toContain(
          'argument=[removePauseAd={removePauseAd}&enableCdnOptimize={enableCdnOptimize}&cdnPreference={cdnPreference}&cdnCacheTtl={cdnCacheTtl}&logLevel={logLevel}]'
        );
        expect(content).toContain(
          'argument=[enableCdnOptimize={enableCdnOptimize}&cdnPreference={cdnPreference}&cdnCacheTtl={cdnCacheTtl}&logLevel={logLevel}]'
        );
      }
    }
  });

  it('rejects invalid-plugin-variable syntax argument={k:${v}} in .lpx', async () => {
    const validLpx = readFileSync(path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'), 'utf8');
    const brokenLpx = validLpx.replace(
      'argument={removeSplashAd,logLevel}',
      'argument={removeSplashAd:${removeSplashAd},logLevel:${logLevel}}'
    );
    expect(brokenLpx).not.toBe(validLpx);

    const errors = await validatePluginContent(brokenLpx, path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'), {
      checkLocalPaths: true,
      rootDir: ROOT_DIR,
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e: string) => e.includes('invalid-plugin-variable'))).toBe(true);
  });

  it('validates classic script argument= edge cases strictly', () => {
    const declared = new Set(['removeSplashAd', 'logLevel', 'bsbServer']);

    // Valid brace variable list
    const used1 = new Set<string>();
    expect(
      validateClassicScriptArgument('{removeSplashAd,logLevel}', declared, used1, 'test:1')
    ).toEqual([]);
    expect(Array.from(used1)).toEqual(['removeSplashAd', 'logLevel']);

    // Valid bracket query template
    const used2 = new Set<string>();
    expect(
      validateClassicScriptArgument('[removeSplashAd={removeSplashAd}&logLevel={logLevel}]', declared, used2, 'test:2')
    ).toEqual([]);
    expect(Array.from(used2)).toEqual(['removeSplashAd', 'logLevel']);

    // Invalid: ${...} inside argument={...}
    const err1: string[] = validateClassicScriptArgument(
      '{removeSplashAd:${removeSplashAd},logLevel:${logLevel}}',
      declared,
      new Set(),
      'test:3'
    );
    expect(err1.some((e) => e.includes('invalid-plugin-variable'))).toBe(true);

    // Invalid: key:value inside argument={...}
    const err2: string[] = validateClassicScriptArgument(
      '{removeSplashAd:true,logLevel:warn}',
      declared,
      new Set(),
      'test:4'
    );
    expect(err2.some((e) => e.includes('invalid-plugin-variable'))).toBe(true);

    // Invalid: ${...} inside argument=[...]
    const err3: string[] = validateClassicScriptArgument(
      '[removeSplashAd=${removeSplashAd}]',
      declared,
      new Set(),
      'test:5'
    );
    expect(err3.some((e) => e.includes('invalid-plugin-variable'))).toBe(true);

    // Invalid: empty {}
    const err4: string[] = validateClassicScriptArgument('{}', declared, new Set(), 'test:6');
    expect(err4.some((e) => e.includes('invalid-plugin-variable'))).toBe(true);

    // Invalid: undeclared variable
    const err5: string[] = validateClassicScriptArgument(
      '{unknownFlag,logLevel}',
      declared,
      new Set(),
      'test:7'
    );
    expect(err5.some((e) => e.includes('unknownFlag'))).toBe(true);

    // Invalid: duplicate variable
    const err6: string[] = validateClassicScriptArgument(
      '{logLevel,logLevel}',
      declared,
      new Set(),
      'test:8'
    );
    expect(err6.some((e) => e.includes('duplicate'))).toBe(true);
  });

  it('validates [Rule] QUIC/HTTPDNS syntax, forbids unscoped global IP-CIDR REJECT, enforces 1:1 Script<->MitM host alignment, and rejects Surge h2=true', async () => {
    expect(validateRuleLine('DOMAIN, httpdns.bilivideo.com, REJECT', 'rule:1')).toEqual([]);
    expect(
      validateRuleLine('AND,((DOMAIN-SUFFIX,biliapi.net),(DEST-PORT,443),(PROTOCOL,UDP)),REJECT', 'rule:2')
    ).toEqual([]);
    expect(
      validateRuleLine(
        'URL-REGEX, ^https?:\\/\\/(?:app\\.(?:bilibili\\.com|biliapi\\.net|biliapi\\.com)|api\\.(?:bilibili\\.com|biliapi\\.net))\\/x\\/resource\\/ip(?:\\?.*)?$, REJECT',
        'rule:3'
      )
    ).toEqual([]);
    // Unscoped global IP-CIDR REJECT (e.g. shared AliCloud HTTPDNS 203.107.1.0/24) must be rejected
    const cidrRejectErrs: string[] = validateRuleLine('IP-CIDR, 203.107.1.0/24, REJECT, no-resolve', 'rule:4');
    expect(cidrRejectErrs.some((e) => e.includes('IP-CIDR REJECT'))).toBe(true);
    expect(validateRuleLine('AND,((DOMAIN-SUFFIX,biliapi.net),(PROTOCOL,BOGUS)),REJECT', 'rule:5').length).toBeGreaterThan(
      0
    );
    expect(validateRuleLine('IP-CIDR, 999.1.1.1/24, DIRECT', 'rule:6').length).toBeGreaterThan(0);

    // extractHostsFromPattern must expand ALL regex alternatives without filtering against EXPECTED_MITM_HOSTS
    const expanded = extractHostsFromPattern(
      '^https:\\/\\/(?:grpc|app)\\.(?:biliapi\\.net|bilibili\\.com|biliapi\\.com)\\/bilibili\\.app\\.viewunite\\.v1\\.View\\/ViewProgress$'
    );
    expect(Array.from(expanded).sort()).toEqual([
      'app.biliapi.com',
      'app.biliapi.net',
      'app.bilibili.com',
      'grpc.biliapi.com',
      'grpc.biliapi.net',
      'grpc.bilibili.com',
    ]);

    const validLpx = readFileSync(path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'), 'utf8');

    // Surge-only h2 = true in [MitM] must be rejected
    const withSurgeH2 = `${validLpx.trimEnd()}\nh2 = true\n`;
    const h2Errors = await validatePluginContent(withSurgeH2, path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'), {
      checkLocalPaths: true,
      rootDir: ROOT_DIR,
    });
    expect(h2Errors.some((e: string) => e.includes('h2 ='))).toBe(true);

    // Script regex expanding an un-MitM'd host (grpc.biliapi.com) MUST be caught even if all EXPECTED_MITM_HOSTS exist
    const withUncoveredHost = validLpx.replace(
      'grpc\\.(?:biliapi\\.net|bilibili\\.com)',
      'grpc\\.(?:biliapi\\.net|bilibili\\.com|biliapi\\.com)'
    );
    expect(withUncoveredHost).not.toBe(validLpx);
    const uncoveredErrors = await validatePluginContent(
      withUncoveredHost,
      path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'),
      { checkLocalPaths: true, rootDir: ROOT_DIR }
    );
    expect(uncoveredErrors.some((e: string) => e.includes('grpc.biliapi.com'))).toBe(true);

    // Redundant MitM host not referenced by any [Script] or [Rule] MUST be caught
    const withRedundantMitm = validLpx.replace(
      'hostname = ',
      'hostname = api.vc.bilibili.com, '
    );
    const redundantErrors = await validatePluginContent(
      withRedundantMitm,
      path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'),
      { checkLocalPaths: true, rootDir: ROOT_DIR }
    );
    expect(redundantErrors.some((e: string) => e.includes('redundant host') && e.includes('api.vc.bilibili.com'))).toBe(
      true
    );
  });

  it('allows ONLY this repository own GitHub raw URL and strictly rejects third-party raw/gist/jsdelivr/bsbsb/myinfo URLs', async () => {
    const ownUrl = `${EXPECTED_PUBLIC_BASE_URL}/bilibili.response.js`;
    expect(isAllowedOwnGithubRawUrl(ownUrl)).toBe(true);
    // Positive cases: trailing comma in Loon [Script] rule, Markdown link wrapped in (...), and outer single-quoted own URL
    expect(findForbiddenReferencesInContent(`script-path=${ownUrl}, timeout=10`, 'test.lpx')).toEqual([]);
    expect(findForbiddenReferencesInContent(`[链接](${ownUrl})`, 'README.md')).toEqual([]);
    expect(findForbiddenReferencesInContent(`const u = '${ownUrl}';`, 'test.js')).toEqual([]);

    // Matched-delimiter negative cases:
    // 1) Double-quoted URL containing an internal single quote + traversal MUST NOT truncate at the single quote
    expect(
      findForbiddenReferencesInContent(
        `const u = "https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir'sub/../../../other/repo/main/a.js";`,
        'test.js'
      ).length
    ).toBeGreaterThan(0);

    // 2) Unquoted loon://import?plugin= containing an internal single quote + traversal MUST NOT truncate at the single quote
    expect(
      findForbiddenReferencesInContent(
        `loon://import?plugin=https%3A%2F%2Fraw.githubusercontent.com%2Fkkanzhe%2Floon-bilibili-plugin%2Floon-bilibili-mvp%2Fdir'sub%2F..%2F..%2F..%2Fother%2Frepo%2Fa.lpx`,
        'README.md'
      ).length
    ).toBeGreaterThan(0);

    // Ensure README.md itself passes forbidden reference scanning cleanly, while poisoned loon://import links are rejected
    const readmeContent = readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
    expect(findForbiddenReferencesInContent(readmeContent, 'README.md')).toEqual([]);
    expect(
      findForbiddenReferencesInContent(
        'loon://import?plugin=https%3A%2F%2Fraw.githubusercontent.com%2Fother%2Frepo%2Fmain%2Fa.lpx',
        'README.md'
      ).length
    ).toBeGreaterThan(0);

    // Strictly reject third-party raw.githubusercontent.com, prefix-spoofing, mixed/double-encoded traversal,
    // mid-path `,` / `)` / `;` path-traversal & malformed escapes, non-HTTPS, embedded URLs, Gist, jsDelivr, bsbsb.top, and account/myinfo
    const forbiddenCases = [
      'https://raw.githubusercontent.com/otheruser/otherrepo/main/bilibili.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin-evil/main/bilibili.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/../../other/repo/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/.%2e/other/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/%2E./other/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/%2e%2e/other/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/%252e%252e/other/a.js',
      // 6-layer and 7-layer encoded double-dot traversal (fixed-point convergence check)
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/%25252525252e%25252525252e/other/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/%2525252525252e%2525252525252e/other/a.js',
      // Mid-path comma & closing-paren bypass attempts (must NOT truncate mid-path)
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir,sub/../../../other/repo/main/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir)sub/../../../other/repo/main/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir,sub/%25252525252e%25252525252e/x',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir)sub/%252f/x',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir,sub/%zz/x',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir;/../../other/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/..;foo/other/a.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist%2fbilibili.json.js',
      // Double-encoded path separators %252f and %255c
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist%252fbilibili.json.js',
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist%255cbilibili.json.js',
      'http://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist/bilibili.json.js',
      'https://evil.example/https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist/bilibili.json.js',
      'https://raw.githubusercontent.com.evil.example/kkanzhe/loon-bilibili-plugin/dist/bilibili.json.js',
      'https://gist.githubusercontent.com/kkanzhe/deadbeef0123456789/raw/bilibili.json.js',
      'https://gist.github.com/kkanzhe/deadbeef0123456789',
      'https://cdn.jsdelivr.net/gh/kkanzhe/loon-bilibili-plugin/dist/bilibili.json.js',
      'https://bsbsb.top/api/skipSegments',
      'https://app.bilibili.com/x/v2/account/myinfo',
    ];

    expect(hasUnsafePathTraversal('/a/.%2e/b')).toBe(true);
    expect(hasUnsafePathTraversal('/a/%2E./b')).toBe(true);
    expect(hasUnsafePathTraversal('/a/%252e%252e/b')).toBe(true);
    expect(hasUnsafePathTraversal('/a/%25252525252e%25252525252e/b')).toBe(true);
    expect(hasUnsafePathTraversal('/a/%2525252525252e%2525252525252e/b')).toBe(true);
    expect(hasUnsafePathTraversal('/a/b%252fc')).toBe(true);
    expect(hasUnsafePathTraversal('/a/b%255cc')).toBe(true);
    expect(hasUnsafePathTraversal('/a/dir;/../../b')).toBe(true);

    for (const badUrl of forbiddenCases) {
      const errs = findForbiddenReferencesInContent(`script-path=${badUrl}, timeout=10`, 'test.lpx');
      expect(errs.length, `Expected forbidden error for ${badUrl}`).toBeGreaterThan(0);
    }

    const validLpx = readFileSync(path.join(ROOT_DIR, 'dist/bilibili-purify.lpx'), 'utf8');

    // 1) Reject third-party raw URL
    const withThirdPartyRaw = validLpx.replace(
      `${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`,
      'https://raw.githubusercontent.com/someone/else/main/bilibili.json.js'
    );
    const thirdPartyErrs = await validatePluginContent(withThirdPartyRaw, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(thirdPartyErrs.some((e: string) => e.includes('external GitHub raw script URL'))).toBe(true);

    // 2) Reject Gist URL
    const withGistUrl = validLpx.replace(
      `${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`,
      'https://gist.githubusercontent.com/kkanzhe/deadbeef/raw/bilibili.json.js'
    );
    const gistErrs = await validatePluginContent(withGistUrl, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(gistErrs.some((e: string) => e.includes('GitHub Gist URL'))).toBe(true);

    // 3) Reject unknown external domain replacing a single [Script] rule (https://example.invalid/x.js)
    const withUnknownDomain = validLpx.replace(
      `${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`,
      'https://example.invalid/x.js'
    );
    const unknownDomainErrs = await validatePluginContent(withUnknownDomain, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(unknownDomainErrs.some((e: string) => e.includes('unexpected script-path') && e.includes('https://example.invalid/x.js'))).toBe(true);

    // 4) Reject duplicate script-path parameter (exact case AND mixed-case `Script-Path=`) and duplicate `tag=`
    const withDuplicateScriptPath = validLpx.replace(
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js,`,
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js, script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js,`
    );
    const dupErrs = await validatePluginContent(withDuplicateScriptPath, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(dupErrs.some((e: string) => e.includes('duplicate script-path'))).toBe(true);

    const withUpperDuplicateScriptPath = validLpx.replace(
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js,`,
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js, Script-Path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js,`
    );
    const upperDupErrs = await validatePluginContent(withUpperDuplicateScriptPath, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(upperDupErrs.some((e: string) => e.includes('duplicate script-path') && e.includes('Script-Path'))).toBe(
      true
    );

    const withDuplicateTag = validLpx.replace(
      'tag=Bilibili-gRPC-Splash,',
      'tag=Bilibili-gRPC-Teenager,'
    );
    const dupTagErrs = await validatePluginContent(withDuplicateTag, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(dupTagErrs.some((e: string) => e.includes('duplicate [Script] tag'))).toBe(true);

    // 4b) Reject mismatched rule type <-> script binding (http-request bound to response.js, http-response bound to request.js)
    const reqBoundToResp = validLpx.replace(
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js,`,
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.response.js,`
    );
    const reqBindErrs = await validatePluginContent(reqBoundToResp, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(reqBindErrs.some((e: string) => e.includes('unexpected script-path'))).toBe(true);

    const respTypeSwappedToReq = validLpx.replace(
      'http-response ^https:\\/\\/(?:grpc\\.(?:biliapi\\.net|bilibili\\.com)|app\\.(?:bilibili\\.com|biliapi\\.net|biliapi\\.com))\\/bilibili\\.app\\.splash\\.v1\\.Splash\\/List',
      'http-request ^https:\\/\\/(?:grpc\\.(?:biliapi\\.net|bilibili\\.com)|app\\.(?:bilibili\\.com|biliapi\\.net|biliapi\\.com))\\/bilibili\\.app\\.splash\\.v1\\.Splash\\/List'
    );
    const respTypeErrs = await validatePluginContent(respTypeSwappedToReq, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(respTypeErrs.some((e: string) => e.includes('mismatches tag'))).toBe(true);

    const jsonBoundToReq = validLpx.replace(
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js, requires-body=true, timeout=10, tag=Bilibili-JSON-Teenager`,
      `script-path=${EXPECTED_PUBLIC_BASE_URL}/bilibili.request.js, requires-body=true, timeout=10, tag=Bilibili-JSON-Teenager`
    );
    const jsonBindErrs = await validatePluginContent(jsonBoundToReq, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(jsonBindErrs.some((e: string) => e.includes('unexpected script-path'))).toBe(true);

    // 5) Reject semicolon path traversal and mixed-encoding traversal on a [Script] rule
    const withSemicolonTraversal = validLpx.replace(
      `${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`,
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dir;/../../other/a.js'
    );
    const semiErrs = await validatePluginContent(withSemicolonTraversal, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(semiErrs.length).toBeGreaterThan(0);

    const withMixedEncodeTraversal = validLpx.replace(
      `${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`,
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/.%2e/other/a.js'
    );
    const mixedErrs = await validatePluginContent(withMixedEncodeTraversal, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(mixedErrs.length).toBeGreaterThan(0);

    // 6) Reject same-repo wrong path / wrong script filename / spoofed repo prefix
    const withWrongOwnPath = validLpx.replace(
      `${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`,
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/other-branch/evil.js'
    );
    const wrongOwnPathErrs = await validatePluginContent(withWrongOwnPath, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(wrongOwnPathErrs.some((e: string) => e.includes('unexpected script-path'))).toBe(true);

    const withSpoofPrefix = validLpx.replace(
      `${EXPECTED_PUBLIC_BASE_URL}/bilibili.json.js`,
      'https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin-evil/loon-bilibili-mvp/dist/bilibili.json.js'
    );
    const spoofErrs = await validatePluginContent(withSpoofPrefix, 'dist/bilibili-purify.lpx', {
      checkLocalPaths: false,
    });
    expect(spoofErrs.some((e: string) => e.includes('external GitHub raw script URL'))).toBe(true);

    // 7) Verify --local mode enforces strict per-directory relative paths (dist/ => bare name; plugin/ => dist/...)
    const localPluginLpx = generatePluginContent('lpx', 'dist');
    const localPluginErrors = await validatePluginContent(
      localPluginLpx,
      path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'),
      { localMode: true, checkLocalPaths: true, rootDir: ROOT_DIR }
    );
    expect(localPluginErrors).toEqual([]);

    const localDistLpx = generatePluginContent('lpx', '');
    const localDistErrors = await validatePluginContent(
      localDistLpx,
      path.join(ROOT_DIR, 'dist/bilibili-purify.lpx'),
      { localMode: true, checkLocalPaths: true, rootDir: ROOT_DIR }
    );
    expect(localDistErrors).toEqual([]);

    // dist/ plugin misusing `dist/bilibili.request.js` MUST be rejected in --local mode!
    const badDistLocalLpx = localDistLpx.replace('script-path=bilibili.request.js,', 'script-path=dist/bilibili.request.js,');
    const badDistLocalErrs = await validatePluginContent(
      badDistLocalLpx,
      path.join(ROOT_DIR, 'dist/bilibili-purify.lpx'),
      { localMode: true, checkLocalPaths: true, rootDir: ROOT_DIR }
    );
    expect(badDistLocalErrs.some((e: string) => e.includes('dist/bilibili.request.js') && e.includes('dist/ plugin'))).toBe(
      true
    );

    // plugin/ plugin misusing bare `bilibili.request.js` MUST be rejected in --local mode!
    const badPluginLocalLpx = localPluginLpx.replace('script-path=dist/bilibili.request.js,', 'script-path=bilibili.request.js,');
    const badPluginLocalErrs = await validatePluginContent(
      badPluginLocalLpx,
      path.join(ROOT_DIR, 'plugin/bilibili-purify.lpx'),
      { localMode: true, checkLocalPaths: true, rootDir: ROOT_DIR }
    );
    expect(badPluginLocalErrs.some((e: string) => e.includes('plugin/ plugin'))).toBe(true);
    expect(parseValidatorCliArgs(['--local'])).toEqual({ localMode: true, expectedBaseUrl: '' });

    // 8) Verify build + validate 100% consistency for uppercase hostname, default :443 port, and %2C encoded comma base URLs
    const validSelfHostedPairs = [
      { rawBase: 'https://HOST.invalid/sub', expected: 'https://host.invalid/sub' },
      { rawBase: 'https://host.invalid:443/sub/', expected: 'https://host.invalid/sub' },
      { rawBase: 'https://host.invalid/sub%2Cpart', expected: 'https://host.invalid/sub%2Cpart' },
    ];
    for (const { rawBase, expected } of validSelfHostedPairs) {
      const builtArgs = parseCliArgs(['--base-url', rawBase]);
      const valArgs = parseValidatorCliArgs(['--base-url', rawBase]);
      expect(builtArgs.baseUrl).toBe(expected);
      expect(valArgs.expectedBaseUrl).toBe(expected);

      const builtLpx = generatePluginContent('lpx', builtArgs.baseUrl);
      expect(builtLpx).toContain(`script-path=${expected}/bilibili.request.js`);
      const errs = await validatePluginContent(
        builtLpx,
        path.join(ROOT_DIR, 'dist/bilibili-purify.lpx'),
        { expectedBaseUrl: rawBase, checkLocalPaths: false }
      );
      expect(errs).toEqual([]);
    }
  });

  it('strictly validates build.mjs and validate-plugin.mjs --base-url CLI arguments (P2-3 & fixed-point policy)', () => {
    expect(parseCliArgs([])).toEqual({ baseUrl: EXPECTED_PUBLIC_BASE_URL });
    expect(parseCliArgs(['--local'])).toEqual({ baseUrl: '' });
    expect(parseCliArgs(['--base-url', 'https://cdn.example.test/bili/'])).toEqual({
      baseUrl: 'https://cdn.example.test/bili',
    });
    expect(normalizeAndValidateHttpsBaseUrl('https://HOST.invalid:443/sub///')).toBe(
      'https://host.invalid/sub'
    );
    expect(normalizeAndValidateHttpsBaseUrl('https://host.invalid/sub%2Cpart')).toBe(
      'https://host.invalid/sub%2Cpart'
    );

    // Reject bare comma with explicit %2C hint in both build and validate CLI parsers
    expect(() => parseCliArgs(['--base-url', 'https://host.invalid/sub,part'])).toThrow(/%2C/);
    expect(() => parseValidatorCliArgs(['--base-url', 'https://host.invalid/sub,part'])).toThrow(/%2C/);

    // Reject missing/empty --base-url, triple-slash https:///, bare comma, quotes, control chars,
    // non-HTTPS, query, fragment, userinfo, 6/7-layer encoded dot traversal, and %252f/%255c double-encoded separators
    const badArgvs = [
      ['--base-url'],
      ['--base-url', '--local'],
      ['--base-url='],
      ['--base-url=   '],
      ['--base-url', 'https:///'],
      ['--base-url', 'https:///foo/bar'],
      ['--base-url', 'https://host.invalid/sub,part'],
      ['--base-url', 'https://host.invalid/sub"part'],
      ['--base-url', "https://host.invalid/sub'part"],
      ['--base-url', 'https://host.invalid/sub\tpart'],
      ['--base-url', 'http://cdn.example.test/bili'],
      ['--base-url', 'ftp://cdn.example.test/bili'],
      ['--base-url', 'https://cdn.example.test/bili?token=1'],
      ['--base-url', 'https://cdn.example.test/bili#frag'],
      ['--base-url', 'https://user:pass@cdn.example.test/bili'],
      ['--base-url', 'https://cdn.example.test/bili/../other'],
      ['--base-url', 'https://cdn.example.test/bili/%25252525252e%25252525252e/other'],
      ['--base-url', 'https://cdn.example.test/bili/%2525252525252e%2525252525252e/other'],
      ['--base-url', 'https://cdn.example.test/bili%252fother'],
      ['--base-url', 'https://cdn.example.test/bili%255cother'],
      ['--local', '--base-url', 'https://cdn.example.test/bili'],
    ];
    for (const argv of badArgvs) {
      expect(() => parseCliArgs(argv), `Expected parseCliArgs(${JSON.stringify(argv)}) to throw`).toThrow();
      expect(
        () => parseValidatorCliArgs(argv),
        `Expected parseValidatorCliArgs(${JSON.stringify(argv)}) to throw`
      ).toThrow();
    }
  });
});
