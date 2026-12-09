// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
const api = source('./api.ts');
const startup = source('./index.ts');

describe('HTTP JSON admission wiring', () => {
  it('only parses JSON on routes that admit and use it', () => {
    expect(startup).not.toMatch(/app\.use\(express\.json\(/);
    expect(api).toMatch(/app\.post\('\/api\/log\/client-error',\s*crashLogRateLimiter,\s*parseJson,/);
    expect(api).toMatch(/app\.post\('\/api\/stats\/global',\s*adminStatsWriteRateLimiter,\s*requireToken,\s*parseJson,/);
    expect(api).toMatch(/app\.post\('\/api\/stats\/:deviceId',\s*adminStatsWriteRateLimiter,\s*requireToken,\s*parseJson,/);
  });

  it('reserves terminal exception logging for server errors', () => {
    expect(api).toMatch(/const status = errorStatus\(err\);\s*if \(status >= SERVER_ERROR_STATUS\) \{\s*console\.error\('Unhandled request error:', err\);/);
  });
});
