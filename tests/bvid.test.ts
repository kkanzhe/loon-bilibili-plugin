import { describe, expect, it } from 'vitest';
import { aidToBvid, bvidToAid } from '../src/sponsorblock/bvid.js';

describe('Bilibili aid <-> bvid BigInt conversion', () => {
  const knownPairs: Array<{ aid: bigint; bvid: string }> = [
    { aid: 114782732553975n, bvid: 'BV1Yo3sz6EbG' },
    { aid: 114579232987394n, bvid: 'BV1SJjozWEGf' },
    { aid: 170001n, bvid: 'BV17x411w7KC' },
    { aid: 455017605n, bvid: 'BV1Q541167Qg' },
    { aid: 2n, bvid: 'BV1xx411c7mD' },
  ];

  it.each(knownPairs)('converts aid $aid <-> $bvid accurately', ({ aid, bvid }) => {
    expect(aidToBvid(aid)).toBe(bvid);
    expect(bvidToAid(bvid)).toBe(aid);
  });

  it('round-trips large 48-bit and 50-bit aids', () => {
    const samples = [1n, 1000000000n, 113456789012345n, (1n << 50n) + 123456789n];
    for (const aid of samples) {
      const bvid = aidToBvid(aid);
      expect(bvid).toMatch(/^BV1[0-9A-Za-z]{9}$/);
      expect(bvidToAid(bvid)).toBe(aid);
    }
  });

  it('throws on invalid inputs', () => {
    expect(() => aidToBvid(0n)).toThrow();
    expect(() => aidToBvid(-5n)).toThrow();
    expect(() => bvidToAid('av170001')).toThrow();
    expect(() => bvidToAid('BV1short')).toThrow();
  });
});
