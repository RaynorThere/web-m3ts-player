/** Small localStorage helpers (preferences and resume positions). Fail silently if storage is unavailable. */

function read<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

/** Track choices are remembered by position (Audio 1/2, Napisy 1/2/3): episodes of one series share the layout. */
export const prefs = {
  get audioIndex(): number {
    return read('m2ts.audioIndex', 0);
  },
  set audioIndex(v: number) {
    write('m2ts.audioIndex', v);
  },
  /** 0 = off, otherwise 1-based subtitle track index. */
  get subtitleIndex(): number {
    return read('m2ts.subtitleIndex', 0);
  },
  set subtitleIndex(v: number) {
    write('m2ts.subtitleIndex', v);
  },
  /** Label of the preferred quality variant ('' = original). */
  get quality(): string {
    return read('m2ts.quality', '');
  },
  set quality(v: string) {
    write('m2ts.quality', v);
  },
};

type Positions = Record<string, { t: number; d: number; at: number }>;

export function savePosition(key: string, t: number, duration: number): void {
  if (!key || !Number.isFinite(t)) return;
  const all = read<Positions>('m2ts.positions', {});
  if (duration && t > duration - 60) delete all[key];
  else all[key] = { t, d: duration, at: Date.now() };
  // Keep the 200 most recent entries.
  const entries = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
  write('m2ts.positions', Object.fromEntries(entries));
}

export function loadPosition(key: string): number {
  return read<Positions>('m2ts.positions', {})[key]?.t ?? 0;
}

/** 0..1 progress for list views. */
export function watchedFraction(key: string): number {
  const p = read<Positions>('m2ts.positions', {})[key];
  return p && p.d ? p.t / p.d : 0;
}
