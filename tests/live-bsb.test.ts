import { describe, expect, it } from 'vitest';
import { buildSkipSegmentsUrl, parseAndMergeSegments } from '../src/sponsorblock/client.js';

describe('Live SponsorBlock smoke test (https://bsb.mugendaimewtype.com/)', () => {
  it('reaches /api/status and returns healthy HTTP 200 JSON', async () => {
    const res = await fetch('https://bsb.mugendaimewtype.com/api/status', {
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data).toBeTruthy();
    expect(typeof data).toBe('object');
  });

  it('fetches and parses skipSegments for BV1Yo3sz6EbG (sponsor)', async () => {
    const url = buildSkipSegmentsUrl('https://bsb.mugendaimewtype.com/', 'BV1Yo3sz6EbG', ['sponsor']);
    expect(url).toBe(
      'https://bsb.mugendaimewtype.com/api/skipSegments?videoID=BV1Yo3sz6EbG&categories=%5B%22sponsor%22%5D'
    );

    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
    });
    expect([200, 404]).toContain(res.status);
    if (res.status === 200) {
      const body = await res.text();
      const segments = parseAndMergeSegments(body);
      expect(segments.length).toBeGreaterThan(0);
      for (const seg of segments) {
        expect(seg.end).toBeGreaterThan(seg.start);
        expect(seg.category).toBe('sponsor');
      }
    }
  });
});
