/**
 * Random access points for strict H.264 decoders.
 *
 * Blu-ray streams usually have a single IDR at the very start; later GOPs begin with I-frames
 * carrying a recovery point SEI. Decoding from such an I-frame (after a seek) leaves the decoder
 * without earlier reference frames, while later slices still contain memory management control
 * operations (MMCO) or reference list modifications that point at them. Lenient decoders cope;
 * strict ones (Chromium's software decoder, ffmpeg -err_detect explode) reject the stream.
 *
 * GOPs are processed whole. A GOP is "clean" when every reference list modification inside it
 * resolves to a picture of that GOP. Clean GOPs get their I-frame rewritten into an IDR picture
 * (frame_num renumbered, stale MMCO commands dropped), which makes them true sync samples that any
 * decoder can start from. Other GOPs are passed through (renumbered consistently) and are only
 * decodable by continuing from an earlier sync sample.
 */

import { BitReader, type Sps } from './h264';

export interface Pps {
  ppsId: number;
  spsId: number;
  entropyCodingMode: boolean;
  bottomFieldPicOrderInFramePresent: boolean;
  numSliceGroups: number;
  numRefIdxL0Default: number;
  numRefIdxL1Default: number;
  weightedPred: boolean;
  weightedBipredIdc: number;
  deblockingFilterControlPresent: boolean;
  redundantPicCntPresent: boolean;
}

/** Unescapes the start of a NAL unit, remembering where each RBSP byte came from. */
export function unescapeHead(nal: Uint8Array, max: number): { rbsp: Uint8Array; src: Int32Array } {
  const n = Math.min(nal.length, max);
  const rbsp = new Uint8Array(n);
  const src = new Int32Array(n);
  let o = 0;
  let zeros = 0;
  for (let i = 0; i < n; i++) {
    const b = nal[i];
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    rbsp[o] = b;
    src[o++] = i;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return { rbsp: rbsp.subarray(0, o), src: src.subarray(0, o) };
}

function unescapeAll(nal: Uint8Array): Uint8Array {
  return unescapeHead(nal, nal.length).rbsp;
}

/** Escapes `rbsp` (emulation prevention), optionally followed by raw already-escaped bytes. */
function escape(rbsp: ArrayLike<number>, rbspLen: number, tail?: Uint8Array): Uint8Array {
  const out = new Uint8Array(rbspLen + Math.ceil(rbspLen / 2) + (tail?.length ?? 0));
  let o = 0;
  let zeros = 0;
  for (let i = 0; i < rbspLen; i++) {
    const b = rbsp[i];
    if (zeros >= 2 && b <= 3) {
      out[o++] = 3;
      zeros = 0;
    }
    out[o++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  if (tail) {
    out.set(tail, o);
    o += tail.length;
  }
  return out.subarray(0, o);
}

export function parsePps(nal: Uint8Array): Pps {
  const r = new BitReader(unescapeAll(nal));
  r.skip(8);
  const ppsId = r.ue();
  const spsId = r.ue();
  const entropyCodingMode = r.bit() === 1;
  const bottomFieldPicOrderInFramePresent = r.bit() === 1;
  const numSliceGroups = r.ue() + 1;
  const base = { ppsId, spsId, entropyCodingMode, bottomFieldPicOrderInFramePresent, numSliceGroups };
  if (numSliceGroups > 1) {
    // Slice groups (FMO) never appear on Blu-ray; such streams are left untouched.
    return { ...base, numRefIdxL0Default: 1, numRefIdxL1Default: 1, weightedPred: false, weightedBipredIdc: 0, deblockingFilterControlPresent: false, redundantPicCntPresent: false };
  }
  const numRefIdxL0Default = r.ue() + 1;
  const numRefIdxL1Default = r.ue() + 1;
  const weightedPred = r.bit() === 1;
  const weightedBipredIdc = r.bits(2);
  r.se(); // pic_init_qp
  r.se(); // pic_init_qs
  r.se(); // chroma_qp_index_offset
  const deblockingFilterControlPresent = r.bit() === 1;
  r.skip(1); // constrained_intra_pred
  const redundantPicCntPresent = r.bit() === 1;
  return { ...base, numRefIdxL0Default, numRefIdxL1Default, weightedPred, weightedBipredIdc, deblockingFilterControlPresent, redundantPicCntPresent };
}

class BitWriter {
  private out: number[] = [];
  private cur = 0;
  private n = 0;
  bit(b: number): void {
    this.cur = (this.cur << 1) | (b & 1);
    if (++this.n === 8) {
      this.out.push(this.cur);
      this.cur = 0;
      this.n = 0;
    }
  }
  bits(count: number, v: number): void {
    for (let i = count - 1; i >= 0; i--) this.bit(Math.floor(v / 2 ** i) & 1);
  }
  ue(v: number): void {
    const x = v + 1;
    const len = Math.floor(Math.log2(x));
    this.bits(len, 0);
    this.bits(len + 1, x);
  }
  get aligned(): boolean {
    return this.n === 0;
  }
  copy(src: Uint8Array, from: number, to: number): void {
    for (let p = from; p < to; p++) this.bit((src[p >> 3] >> (7 - (p & 7))) & 1);
  }
  bytes(): number[] {
    return this.out;
  }
}

interface Mmco {
  op: number;
  args: number[];
}

interface ListMod {
  idc: number;
  value: number;
}

export interface SliceHeader {
  nalRefIdc: number;
  nalType: number;
  sliceType: number;
  frameNum: number;
  frameNumPos: number;
  afterFieldFlags: number;
  afterIdrPicId: number;
  fieldPic: boolean;
  mods: ListMod[][];
  markStart: number;
  markEnd: number;
  adaptive: boolean;
  ops: Mmco[];
  headerEnd: number;
  cabac: boolean;
}

const HEADER_BYTES = 1024;

export function parseSliceHeader(rbsp: Uint8Array, sps: Sps, ppsById: Map<number, Pps>): SliceHeader | null {
  const r = new BitReader(rbsp);
  const nalRefIdc = (rbsp[0] >> 5) & 3;
  const nalType = rbsp[0] & 0x1f;
  r.skip(8);
  r.ue(); // first_mb_in_slice
  const sliceType = r.ue() % 5;
  const pps = ppsById.get(r.ue());
  if (!pps || pps.numSliceGroups > 1) return null;
  if (sps.separateColourPlane) r.skip(2);
  const frameNumPos = r.pos;
  const frameNum = r.bits(sps.log2MaxFrameNum);
  let fieldPic = false;
  if (!sps.frameMbsOnly) {
    fieldPic = r.bit() === 1;
    if (fieldPic) r.skip(1);
  }
  const afterFieldFlags = r.pos;
  if (nalType === 5) r.ue(); // idr_pic_id
  const afterIdrPicId = r.pos;
  if (sps.pocType === 0) {
    r.skip(sps.log2MaxPocLsb);
    if (pps.bottomFieldPicOrderInFramePresent && !fieldPic) r.se();
  }
  if (sps.pocType === 1 && !sps.deltaPicOrderAlwaysZero) {
    r.se();
    if (pps.bottomFieldPicOrderInFramePresent && !fieldPic) r.se();
  }
  if (pps.redundantPicCntPresent) r.ue();
  const isB = sliceType === 1;
  const isP = sliceType === 0 || sliceType === 3;
  if (isB) r.skip(1);
  let l0 = pps.numRefIdxL0Default;
  let l1 = pps.numRefIdxL1Default;
  if ((isP || isB) && r.bit()) {
    l0 = r.ue() + 1;
    if (isB) l1 = r.ue() + 1;
  }
  const mods: ListMod[][] = [];
  if (sliceType !== 2 && sliceType !== 4) {
    for (let l = 0; l < (isB ? 2 : 1); l++) {
      const list: ListMod[] = [];
      if (r.bit()) {
        for (let guard = 0; guard < 66; guard++) {
          const idc = r.ue();
          if (idc === 3) break;
          list.push({ idc, value: r.ue() });
        }
      }
      mods.push(list);
    }
  }
  if ((pps.weightedPred && isP) || (pps.weightedBipredIdc === 1 && isB)) {
    r.ue();
    if (sps.chromaArrayType !== 0) r.ue();
    for (const count of isB ? [l0, l1] : [l0]) {
      for (let i = 0; i < count; i++) {
        if (r.bit()) r.se(), r.se();
        if (sps.chromaArrayType !== 0 && r.bit()) for (let j = 0; j < 2; j++) r.se(), r.se();
      }
    }
  }
  const markStart = r.pos;
  let adaptive = false;
  const ops: Mmco[] = [];
  if (nalRefIdc !== 0) {
    if (nalType === 5) r.skip(2);
    else if ((adaptive = r.bit() === 1)) {
      for (let guard = 0; guard < 66; guard++) {
        const op = r.ue();
        if (op === 0) break;
        const args: number[] = [];
        if (op === 1 || op === 3) args.push(r.ue());
        if (op === 2) args.push(r.ue());
        if (op === 3 || op === 6) args.push(r.ue());
        if (op === 4) args.push(r.ue());
        ops.push({ op, args });
      }
    }
  }
  const markEnd = r.pos;
  if (pps.entropyCodingMode && sliceType !== 2 && sliceType !== 4) r.ue();
  r.se(); // slice_qp_delta
  if (sliceType === 3 || sliceType === 4) {
    if (sliceType === 3) r.skip(1);
    r.se();
  }
  if (pps.deblockingFilterControlPresent && r.ue() !== 1) r.se(), r.se();
  if (r.pos > rbsp.length * 8 - 8) return null; // header did not fit in the parsed window
  return {
    nalRefIdc, nalType, sliceType, frameNum, frameNumPos, afterFieldFlags, afterIdrPicId, fieldPic, mods,
    markStart, markEnd, adaptive, ops, headerEnd: r.pos, cabac: pps.entropyCodingMode,
  };
}

type Marking = { kind: 'keep' } | { kind: 'idr' } | { kind: 'adaptive'; ops: Mmco[] };

function rewriteSlice(nal: Uint8Array, head: { rbsp: Uint8Array; src: Int32Array }, h: SliceHeader, nalType: number, frameNum: number, sps: Sps, marking: Marking): Uint8Array {
  const rbsp = h.cabac ? head.rbsp : unescapeAll(nal);
  const w = new BitWriter();
  w.bits(8, (rbsp[0] & 0xe0) | nalType);
  w.copy(rbsp, 8, h.frameNumPos);
  w.bits(sps.log2MaxFrameNum, frameNum);
  w.copy(rbsp, h.frameNumPos + sps.log2MaxFrameNum, h.afterFieldFlags);
  if (nalType === 5) {
    if (h.nalType === 5) w.copy(rbsp, h.afterFieldFlags, h.afterIdrPicId);
    else w.ue(0); // idr_pic_id
  }
  w.copy(rbsp, h.afterIdrPicId, h.markStart);
  if (h.nalRefIdc !== 0) {
    if (marking.kind === 'keep') w.copy(rbsp, h.markStart, h.markEnd);
    else if (marking.kind === 'idr') w.bits(2, 0); // no_output_of_prior_pics, long_term_reference
    else {
      w.bit(1);
      for (const m of marking.ops) {
        w.ue(m.op);
        if (m.op === 1 || m.op === 3) w.ue(m.args[0]);
        if (m.op === 2) w.ue(m.args[0]);
        if (m.op === 3) w.ue(m.args[1]);
        if (m.op === 6 || m.op === 4) w.ue(m.args[0]);
      }
      w.ue(0);
    }
  }
  w.copy(rbsp, h.markEnd, h.headerEnd);
  if (h.cabac) {
    while (!w.aligned) w.bit(1); // cabac_alignment_one_bit
    // Slice data is byte aligned: escape the new header plus a few data bytes, then append the
    // original (already escaped) bytes. The 8 overlapping bytes keep the emulation state in sync.
    const dataStart = Math.ceil(h.headerEnd / 8);
    const overlap = Math.min(8, head.rbsp.length - dataStart);
    const bytes = w.bytes();
    for (let i = 0; i < overlap; i++) bytes.push(head.rbsp[dataStart + i]);
    const resumeAt = overlap > 0 ? head.src[dataStart + overlap - 1] + 1 : nal.length;
    return escape(bytes, bytes.length, nal.subarray(resumeAt));
  }
  w.copy(rbsp, h.headerEnd, rbsp.length * 8);
  const bytes = w.bytes();
  return escape(bytes, bytes.length);
}

/** Simulated decoded picture buffer (reference marking only), in renumbered frame_num space. */
class RefState {
  short: number[] = [];
  long = new Set<number>();

  clone(): RefState {
    const c = new RefState();
    c.short = [...this.short];
    c.long = new Set(this.long);
    return c;
  }

  clear(): void {
    this.short = [];
    this.long.clear();
  }

  /** MMCO commands whose target picture exists (others would make strict decoders fail). */
  validOps(ops: Mmco[], frameNum: number, max: number): Mmco[] {
    const short = new Set(this.short);
    const kept: Mmco[] = [];
    for (const m of ops) {
      if (m.op === 1 || m.op === 3) {
        const fn = (((frameNum - (m.args[0] + 1)) % max) + max) % max;
        if (!short.has(fn)) continue;
        short.delete(fn);
      } else if (m.op === 2 && !this.long.has(m.args[0])) continue;
      kept.push(m);
    }
    return kept;
  }

  /** Whether all list modifications of a slice reference pictures that exist. */
  resolves(h: SliceHeader, frameNum: number, max: number): boolean {
    for (const list of h.mods) {
      let pred = frameNum;
      for (const m of list) {
        if (m.idc === 0 || m.idc === 1) {
          pred = m.idc === 0 ? pred - (m.value + 1) : pred + (m.value + 1);
          pred = ((pred % max) + max) % max;
          if (!this.short.includes(pred)) return false;
        } else if (m.idc === 2 && !this.long.has(m.value)) return false;
      }
    }
    return true;
  }

  /** Applies reference marking for a decoded picture. */
  mark(h: SliceHeader, frameNum: number, ops: Mmco[] | null, idr: boolean, maxRefs: number, max: number): void {
    if (h.nalRefIdc === 0) return;
    if (idr) {
      this.short = [frameNum];
      this.long.clear();
      return;
    }
    let currentIsLong = false;
    if (ops) {
      for (const m of ops) {
        if (m.op === 1 || m.op === 3) {
          const fn = (((frameNum - (m.args[0] + 1)) % max) + max) % max;
          this.short = this.short.filter((s) => s !== fn);
          if (m.op === 3) this.long.add(m.args[1]);
        } else if (m.op === 2) {
          this.long.delete(m.args[0]);
        } else if (m.op === 4) {
          for (const l of [...this.long]) if (l >= m.args[0]) this.long.delete(l);
        } else if (m.op === 5) {
          this.clear();
        } else if (m.op === 6) {
          this.long.add(m.args[0]);
          currentIsLong = true;
        }
      }
    } else {
      const wrap = (fn: number) => (fn > frameNum ? fn - max : fn);
      while (this.short.length && this.short.length + this.long.size >= Math.max(1, maxRefs)) {
        let minIdx = 0;
        for (let i = 1; i < this.short.length; i++) if (wrap(this.short[i]) < wrap(this.short[minIdx])) minIdx = i;
        this.short.splice(minIdx, 1);
      }
    }
    if (!currentIsLong && !this.short.includes(frameNum)) this.short.push(frameNum);
  }
}

interface ParsedFrame {
  nals: Uint8Array[];
  slices: { index: number; head: { rbsp: Uint8Array; src: Int32Array }; h: SliceHeader }[];
}

export interface GopResult {
  /** Rewritten NAL units per input frame (null = drop that frame), or null to drop the whole GOP. */
  frames: (Uint8Array[] | null)[] | null;
  /** True if the first frame is now an IDR (a sync sample). */
  sync: boolean;
}

export class RandomAccessFixer {
  private sps?: Sps;
  private pps = new Map<number, Pps>();
  private refs = new RefState();
  /** frame_num of the last inserted IDR in the original numbering (0 when not rewriting). */
  private offset = 0;
  private rewriting = false;
  /** Diagnostics. */
  stats = { idrInserted: 0, dirtyGops: 0, droppedGops: 0, mmcoRemoved: 0, slicesRewritten: 0 };

  setSps(sps: Sps): void {
    this.sps = sps;
  }

  addPps(nal: Uint8Array): void {
    const p = parsePps(nal);
    this.pps.set(p.ppsId, p);
  }

  /**
   * Processes one GOP in decode order (first frame = keyframe). `leading[i]` marks pictures shown
   * before the keyframe (they reference the previous GOP). `continuous` is false when the decoder
   * has no earlier state (start of a run after a seek): a dirty GOP is then dropped.
   */
  processGop(frames: Uint8Array[][], leading: boolean[], continuous: boolean): GopResult {
    const sps = this.sps;
    if (!sps || !frames.length) return { frames, sync: !continuous };
    const max = 2 ** sps.log2MaxFrameNum;
    const all = frames.map((nals) => this.parse(nals, sps));
    // Leading pictures cannot be decoded once the keyframe becomes an IDR.
    const parsed = all.filter((_, i) => !leading[i]);
    const first = parsed[0].slices[0]?.h;
    if (!first || parsed.some((p) => p.slices.some((s) => s.h.fieldPic))) {
      // Unsupported (field coding or unparsable): pass through untouched.
      return { frames, sync: !continuous };
    }

    if (first.nalType === 5) {
      // Real IDR: no rewriting needed from here on.
      this.rewriting = false;
      this.offset = 0;
      this.refs.clear();
      return this.expand(this.apply(parsed, sps, max, false), leading);
    }

    // Would this GOP decode on its own if its I-frame were an IDR? Dropping a leading *reference*
    // picture would leave a frame_num gap, so such GOPs never qualify.
    const probe = new RefState();
    let clean = !all.some((p, i) => leading[i] && p.slices[0]?.h.nalRefIdc);
    for (let i = 0; i < parsed.length && clean; i++) {
      const h = parsed[i].slices[0].h;
      const fn = (h.frameNum - first.frameNum + max) % max;
      for (const s of parsed[i].slices) if (!probe.resolves(s.h, fn, max)) clean = false;
      probe.mark(h, fn, h.adaptive ? probe.validOps(h.ops, fn, max) : null, i === 0, sps.maxNumRefFrames, max);
    }

    if (clean) {
      this.rewriting = true;
      this.offset = first.frameNum;
      this.refs.clear();
      this.stats.idrInserted++;
      return this.expand(this.apply(parsed, sps, max, true), leading);
    }
    this.stats.dirtyGops++;
    if (!continuous) {
      this.stats.droppedGops++;
      return { frames: null, sync: false };
    }
    return this.apply(all, sps, max, false);
  }

  /** Maps results for non-leading frames back onto the full frame list (leading ones dropped). */
  private expand(r: GopResult, leading: boolean[]): GopResult {
    if (!r.frames || !leading.some(Boolean)) return r;
    let j = 0;
    return { frames: leading.map((l) => (l ? null : r.frames![j++])), sync: r.sync };
  }

  private parse(nals: Uint8Array[], sps: Sps): ParsedFrame {
    const slices: ParsedFrame['slices'] = [];
    nals.forEach((nal, index) => {
      const type = nal[0] & 0x1f;
      if (type !== 1 && type !== 5) return;
      const head = unescapeHead(nal, HEADER_BYTES);
      const h = parseSliceHeader(head.rbsp, sps, this.pps);
      if (h) slices.push({ index, head, h });
    });
    return { nals, slices };
  }

  private apply(parsed: ParsedFrame[], sps: Sps, max: number, makeIdr: boolean): GopResult {
    const out = parsed.map((frame, i) => {
      const first = frame.slices[0]?.h;
      if (!first) return frame.nals;
      const idr = makeIdr && i === 0;
      if (!this.rewriting) {
        this.refs.mark(first, first.frameNum, first.adaptive ? first.ops : null, first.nalType === 5, sps.maxNumRefFrames, max);
        return frame.nals;
      }
      const fn = (first.frameNum - this.offset + max) % max;
      let marking: Marking = { kind: 'keep' };
      let ops: Mmco[] | null = first.adaptive ? first.ops : null;
      if (idr) marking = { kind: 'idr' };
      else if (first.adaptive && first.nalRefIdc) {
        const valid = this.refs.validOps(first.ops, fn, max);
        if (valid.length !== first.ops.length) {
          this.stats.mmcoRemoved += first.ops.length - valid.length;
          marking = { kind: 'adaptive', ops: valid };
          ops = valid;
        }
      }
      this.refs.mark(first, fn, ops, idr, sps.maxNumRefFrames, max);
      const nals = frame.nals.slice();
      for (const s of frame.slices) {
        if (!idr && fn === s.h.frameNum && marking.kind === 'keep') continue;
        nals[s.index] = rewriteSlice(frame.nals[s.index], s.head, s.h, idr ? 5 : s.h.nalType, fn, sps, marking);
        this.stats.slicesRewritten++;
      }
      return nals;
    });
    return { frames: out, sync: makeIdr || parsed[0].slices[0]?.h.nalType === 5 };
  }
}
