const XOR_CODE = 23442827791579n;
const MASK_CODE = 2251799813685247n; // (1n << 51n) - 1n
const MAX_AID = 1n << 51n;
const BASE = 58n;
const ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';

const CHAR_MAP = new Map<string, bigint>();
for (let i = 0; i < ALPHABET.length; i += 1) {
  CHAR_MAP.set(ALPHABET[i]!, BigInt(i));
}

export function aidToBvid(aidInput: bigint | number | string): string {
  const aid = typeof aidInput === 'bigint' ? aidInput : BigInt(aidInput);
  if (aid <= 0n || aid >= MAX_AID) {
    throw new RangeError(`aid out of valid range: ${aid.toString()}`);
  }

  const chars = ['B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0'];
  let idx = 11;
  let tmp = (MAX_AID | aid) ^ XOR_CODE;

  while (tmp > 0n && idx >= 3) {
    chars[idx] = ALPHABET[Number(tmp % BASE)]!;
    tmp /= BASE;
    idx -= 1;
  }

  // Swap positions 3 <-> 9 and 4 <-> 7
  const t3 = chars[3]!;
  chars[3] = chars[9]!;
  chars[9] = t3;

  const t4 = chars[4]!;
  chars[4] = chars[7]!;
  chars[7] = t4;

  return chars.join('');
}

export function bvidToAid(bvid: string): bigint {
  if (typeof bvid !== 'string' || bvid.length !== 12 || !bvid.startsWith('BV1')) {
    throw new Error(`Invalid BVID format: ${bvid}`);
  }

  const chars = bvid.split('');

  // Reverse swaps 3 <-> 9 and 4 <-> 7
  const t3 = chars[3]!;
  chars[3] = chars[9]!;
  chars[9] = t3;

  const t4 = chars[4]!;
  chars[4] = chars[7]!;
  chars[7] = t4;

  let tmp = 0n;
  for (let i = 3; i < 12; i += 1) {
    const val = CHAR_MAP.get(chars[i]!);
    if (val === undefined) {
      throw new Error(`Invalid BVID character '${chars[i]}' at index ${i}`);
    }
    tmp = tmp * BASE + val;
  }

  return (tmp & MASK_CODE) ^ XOR_CODE;
}
