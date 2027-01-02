/**
 * Quality variants of one episode, recognised by file name:
 *   "EP1.m2ts"          – the original
 *   "EP1 [1080p].m2ts"  – a smaller copy made with tools/make-variants.mjs
 *   "EP1 [720p].m2ts"
 * Variants of an episode live side by side (same folder); the player lets the viewer switch.
 */

export const ORIGINAL_LABEL = 'Oryginał';

export interface Variant<T> {
  label: string;
  /** Larger = higher bitrate; used for ordering and for "a lower quality exists". */
  size: number;
  item: T;
}

export interface Episode<T> {
  /** Display name (file name without the quality suffix). */
  name: string;
  /** Ordered from the highest to the lowest quality (original first). */
  variants: Variant<T>[];
}

const SUFFIX = /^(.*?)\s*\[([^\]]+)\](\.[^.]+)$/;

/** Splits "EP1 [720p].m2ts" into its episode name "EP1.m2ts" and label "720p" (null for an original). */
export function parseVariantName(name: string): { episode: string; label: string | null } {
  const m = SUFFIX.exec(name);
  if (!m || !m[1]) return { episode: name, label: null };
  return { episode: m[1] + m[3], label: m[2].trim() };
}

/**
 * Groups files into episodes. `group` separates equally named files in different folders.
 * Episodes keep the order in which their first file appears.
 */
export function groupVariants<T>(items: T[], name: (t: T) => string, size: (t: T) => number | undefined, group: (t: T) => string = () => ''): Episode<T>[] {
  const episodes = new Map<string, Episode<T>>();
  for (const item of items) {
    const { episode, label } = parseVariantName(name(item));
    const key = `${group(item)}\u0000${episode.toLowerCase()}`;
    let e = episodes.get(key);
    if (!e) episodes.set(key, (e = { name: episode, variants: [] }));
    e.variants.push({ label: label ?? ORIGINAL_LABEL, size: size(item) ?? 0, item });
  }
  for (const e of episodes.values()) {
    e.variants.sort((a, b) => Number(b.label === ORIGINAL_LABEL) - Number(a.label === ORIGINAL_LABEL) || b.size - a.size);
  }
  return [...episodes.values()];
}

/**
 * Index of the variant to play: the preferred label if present; otherwise, if a smaller copy was
 * preferred, the best smaller copy there is (the connection is probably still weak); else the original.
 */
export function pickVariant<T>(e: Episode<T>, preferred: string): number {
  const i = e.variants.findIndex((v) => v.label === preferred);
  if (i >= 0) return i;
  if (preferred && preferred !== ORIGINAL_LABEL) {
    const smaller = e.variants.findIndex((v) => v.label !== ORIGINAL_LABEL);
    if (smaller >= 0) return smaller;
  }
  return 0;
}
