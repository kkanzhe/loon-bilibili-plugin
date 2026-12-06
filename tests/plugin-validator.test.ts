import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error JS ESM validator module
import { validateClassicScriptArgument, validatePluginContent } from '../scripts/validate-plugin.mjs';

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
});
