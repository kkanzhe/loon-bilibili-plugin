import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error JS ESM validator module
import { extractHostsFromPattern, validateClassicScriptArgument, validatePluginContent, validateRuleLine } from '../scripts/validate-plugin.mjs';

const ROOT_DIR = path.resolve(process.cwd());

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
});
