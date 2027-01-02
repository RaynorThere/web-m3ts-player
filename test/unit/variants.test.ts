import { describe, it, expect } from 'vitest';
import { groupVariants, parseVariantName, pickVariant, ORIGINAL_LABEL } from '../../src/library/variants';

interface F {
  name: string;
  size: number;
  parent?: string;
}

const group = (files: F[]) => groupVariants(files, (f) => f.name, (f) => f.size, (f) => f.parent ?? '');

describe('quality variants', () => {
  it('parses names', () => {
    expect(parseVariantName('EP1.m2ts')).toEqual({ episode: 'EP1.m2ts', label: null });
    expect(parseVariantName('EP1 [720p].m2ts')).toEqual({ episode: 'EP1.m2ts', label: '720p' });
    expect(parseVariantName('Show - 01 [1080p].m2ts')).toEqual({ episode: 'Show - 01.m2ts', label: '1080p' });
    expect(parseVariantName('[720p].m2ts')).toEqual({ episode: '[720p].m2ts', label: null });
  });

  it('groups variants with the original first, then by size', () => {
    const eps = group([
      { name: 'EP1 [720p].m2ts', size: 700 },
      { name: 'EP1.m2ts', size: 4000 },
      { name: 'EP2.m2ts', size: 4100 },
      { name: 'EP1 [1080p].m2ts', size: 1400 },
    ]);
    expect(eps.map((e) => e.name)).toEqual(['EP1.m2ts', 'EP2.m2ts']);
    expect(eps[0].variants.map((v) => v.label)).toEqual([ORIGINAL_LABEL, '1080p', '720p']);
    expect(eps[1].variants).toHaveLength(1);
  });

  it('keeps equally named files from different folders apart', () => {
    const eps = group([
      { name: 'EP1.m2ts', size: 1, parent: 'a' },
      { name: 'EP1.m2ts', size: 1, parent: 'b' },
    ]);
    expect(eps).toHaveLength(2);
  });

  it('picks the preferred quality, falling back sensibly', () => {
    const [ep] = group([
      { name: 'EP1.m2ts', size: 4000 },
      { name: 'EP1 [1080p].m2ts', size: 1400 },
    ]);
    expect(pickVariant(ep, '1080p')).toBe(1);
    expect(pickVariant(ep, ORIGINAL_LABEL)).toBe(0);
    expect(pickVariant(ep, '')).toBe(0);
    // A smaller copy was preferred but this episode has another one: still avoid the original.
    expect(pickVariant(ep, '720p')).toBe(1);
    const [only] = group([{ name: 'EP2.m2ts', size: 4000 }]);
    expect(pickVariant(only, '720p')).toBe(0);
  });
});
