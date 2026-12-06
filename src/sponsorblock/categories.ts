export interface CategoryMeta {
  label: string;
  emoji: string;
  /** High-brightness 24-bit RGB integer for Bilibili DanmakuElem.color (field 5) */
  color: number;
}

export const DEFAULT_BSB_CATEGORIES: readonly string[] = [
  'sponsor',
  'selfpromo',
  'intro',
  'outro',
  'interaction',
  'preview',
];

export const DEFAULT_CATEGORY_META: CategoryMeta = {
  label: '跳过片段',
  emoji: '🟢',
  color: 0x00ff66, // 65382
};

export const CATEGORY_META: Readonly<Record<string, CategoryMeta>> = {
  sponsor: {
    label: '赞助广告',
    emoji: '🟢',
    color: 0x00ff66, // 65382
  },
  selfpromo: {
    label: '自我推广',
    emoji: '🟡',
    color: 0xffee00, // 16772608
  },
  intro: {
    label: '片头',
    emoji: '🩵',
    color: 0x00f0ff, // 61695
  },
  outro: {
    label: '片尾',
    emoji: '🔵',
    color: 0x60a5fa, // 6333946
  },
  interaction: {
    label: '三连提醒',
    emoji: '🟣',
    color: 0xff66ff, // 16738047
  },
  preview: {
    label: '预告回顾',
    emoji: '🔷',
    color: 0x38bdf8, // 3718648
  },
  filler: {
    label: '填充闲聊',
    emoji: '🟪',
    color: 0xc084fc, // 12616956
  },
  music_offtopic: {
    label: '非音乐部分',
    emoji: '🟠',
    color: 0xffaa00, // 16755200
  },
  exclusive_access: {
    label: '专属合作',
    emoji: '🟩',
    color: 0x34d399, // 3462041
  },
  poi_highlight: {
    label: '精彩看点',
    emoji: '⭐',
    color: 0xffd700, // 16766720
  },
};

export function getCategoryMeta(category: string): CategoryMeta {
  return CATEGORY_META[category] ?? DEFAULT_CATEGORY_META;
}

export function getCategoryLabel(category: string): string {
  return getCategoryMeta(category).label;
}

export function getCategoryChapterLabel(category: string): string {
  const meta = getCategoryMeta(category);
  return `${meta.emoji} ${meta.label}`;
}

export function getCategoryDanmakuColor(category: string): number {
  return getCategoryMeta(category).color;
}
