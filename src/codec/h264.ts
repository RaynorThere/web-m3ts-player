/** H.264 Annex B helpers: NAL splitting, SPS parsing, avcC and length-prefixed samples. */

export interface Sps {
  raw: Uint8Array;
  profileIdc: number;
  constraintFlags: number;
  levelIdc: number;
  width: number;
  height: number;
  sarNum: number;
  sarDen: number;
  /** Fields needed to parse slice headers. */
  spsId: number;
  chromaArrayType: number;
  separateColourPlane: boolean;
  log2MaxFrameNum: number;
  pocType: number;
  log2MaxPocLsb: number;
  deltaPicOrderAlwaysZero: boolean;
  maxNumRefFrames: number;
  frameMbsOnly: boolean;
}

export interface AccessUnit {
  pts: number;
  dts: number;
  keyframe: boolean;
  /** NAL units without start codes (AUDs removed). */
  nals: Uint8Array[];
}

/** Splits an Annex B byte stream into NAL units (without start codes). */
export function splitNals(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const n = data.length;
  let i = 0;
  let start = -1;
  while (i + 2 < n) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      if (start >= 0) {
        let end = i;
        while (end > start && data[end - 1] === 0) end--;
        if (end > start) out.push(data.subarray(start, end));
      }
      i += 3;
      start = i;
    } else {
      i++;
    }
  }
  if (start >= 0 && start < n) out.push(data.subarray(start, n));
  return out;
}

/** Removes emulation prevention bytes (00 00 03 -> 00 00). */
export function unescapeRbsp(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length);
  let o = 0;
  let zeros = 0;
  for (let i = 0; i < nal.length; i++) {
    const b = nal[i];
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[o++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, o);
}

export class BitReader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  get bitsLeft(): number {
    return this.buf.length * 8 - this.pos;
  }
  bit(): number {
    const v = (this.buf[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0 && zeros < 32) zeros++;
    return 2 ** zeros - 1 + this.bits(zeros);
  }
  se(): number {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -k / 2;
  }
  skip(n: number): void {
    this.pos += n;
  }
}

function skipScalingList(r: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) next = (last + r.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

const SAR_TABLE: [number, number][] = [
  [0, 0], [1, 1], [12, 11], [10, 11], [16, 11], [40, 33], [24, 11], [20, 11], [32, 11],
  [80, 33], [18, 11], [15, 11], [64, 33], [160, 99], [4, 3], [3, 2], [2, 1],
];

export function parseSps(nal: Uint8Array): Sps {
  const r = new BitReader(unescapeRbsp(nal));
  r.skip(8); // NAL header
  const profileIdc = r.bits(8);
  const constraintFlags = r.bits(8);
  const levelIdc = r.bits(8);
  const spsId = r.ue();
  let chromaFormatIdc = 1;
  let separateColourPlane = false;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc)) {
    chromaFormatIdc = r.ue();
    if (chromaFormatIdc === 3) separateColourPlane = r.bit() === 1;
    r.ue(); // bit_depth_luma
    r.ue(); // bit_depth_chroma
    r.skip(1); // qpprime_y_zero_transform_bypass
    if (r.bit()) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) if (r.bit()) skipScalingList(r, i < 6 ? 16 : 64);
    }
  }
  const log2MaxFrameNum = r.ue() + 4;
  const pocType = r.ue();
  let log2MaxPocLsb = 0;
  let deltaPicOrderAlwaysZero = false;
  if (pocType === 0) log2MaxPocLsb = r.ue() + 4;
  else if (pocType === 1) {
    deltaPicOrderAlwaysZero = r.bit() === 1;
    r.se();
    r.se();
    const n = r.ue();
    for (let i = 0; i < n; i++) r.se();
  }
  const maxNumRefFrames = r.ue();
  r.skip(1);
  const widthMbs = r.ue() + 1;
  const heightMapUnits = r.ue() + 1;
  const frameMbsOnly = r.bit();
  if (!frameMbsOnly) r.skip(1);
  r.skip(1); // direct_8x8_inference
  let cropL = 0, cropR = 0, cropT = 0, cropB = 0;
  if (r.bit()) {
    cropL = r.ue();
    cropR = r.ue();
    cropT = r.ue();
    cropB = r.ue();
  }
  let sarNum = 1, sarDen = 1;
  if (r.bit()) {
    // VUI
    if (r.bit()) {
      const idc = r.bits(8);
      if (idc === 255) {
        sarNum = r.bits(16);
        sarDen = r.bits(16);
      } else if (SAR_TABLE[idc]) [sarNum, sarDen] = SAR_TABLE[idc];
    }
  }
  const subW = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subH = chromaFormatIdc === 1 ? 2 : 1;
  const cropUnitX = chromaFormatIdc === 0 ? 1 : subW;
  const cropUnitY = (chromaFormatIdc === 0 ? 1 : subH) * (2 - frameMbsOnly);
  const width = widthMbs * 16 - cropUnitX * (cropL + cropR);
  const height = (2 - frameMbsOnly) * heightMapUnits * 16 - cropUnitY * (cropT + cropB);
  return {
    raw: nal, profileIdc, constraintFlags, levelIdc, width, height, sarNum: sarNum || 1, sarDen: sarDen || 1,
    spsId, chromaArrayType: separateColourPlane ? 0 : chromaFormatIdc, separateColourPlane, log2MaxFrameNum, pocType,
    log2MaxPocLsb, deltaPicOrderAlwaysZero, maxNumRefFrames, frameMbsOnly: frameMbsOnly === 1,
  };
}

/** MSE/RFC 6381 codec string, e.g. avc1.640029. */
export function avcCodecString(sps: Sps): string {
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `avc1.${hex(sps.profileIdc)}${hex(sps.constraintFlags)}${hex(sps.levelIdc)}`;
}

/** AVCDecoderConfigurationRecord. */
export function buildAvcC(sps: Sps, ppsList: Uint8Array[]): Uint8Array {
  const size = 8 + sps.raw.length + 1 + ppsList.reduce((a, p) => a + 2 + p.length, 0);
  const out = new Uint8Array(size);
  let o = 0;
  out[o++] = 1;
  out[o++] = sps.profileIdc;
  out[o++] = sps.constraintFlags;
  out[o++] = sps.levelIdc;
  out[o++] = 0xff; // 4-byte NAL lengths
  out[o++] = 0xe1; // 1 SPS
  out[o++] = sps.raw.length >> 8;
  out[o++] = sps.raw.length & 0xff;
  out.set(sps.raw, o);
  o += sps.raw.length;
  out[o++] = ppsList.length;
  for (const pps of ppsList) {
    out[o++] = pps.length >> 8;
    out[o++] = pps.length & 0xff;
    out.set(pps, o);
    o += pps.length;
  }
  return out;
}

/** Concatenates NAL units with 4-byte big-endian length prefixes. */
export function toLengthPrefixed(nals: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(nals.reduce((a, n) => a + 4 + n.length, 0));
  const view = new DataView(out.buffer);
  let o = 0;
  for (const n of nals) {
    view.setUint32(o, n.length);
    out.set(n, o + 4);
    o += 4 + n.length;
  }
  return out;
}

/** First slice's slice_type (0..9) or -1. */
function sliceType(nal: Uint8Array): number {
  const r = new BitReader(unescapeRbsp(nal.subarray(0, Math.min(nal.length, 32))));
  r.skip(8);
  r.ue(); // first_mb_in_slice
  return r.ue();
}

/**
 * Collects H.264 access units from PES payloads. On Blu-ray every video PES carries exactly
 * one access unit, so each PES becomes one sample.
 */
export class H264Parser {
  sps?: Sps;
  pps: Uint8Array[] = [];
  /** Changes whenever SPS/PPS content changes (signals a new init segment is needed). */
  configVersion = 0;
  /** Whether the stream uses recovery point SEIs to mark random access points. */
  private usesRecoveryPoints = false;

  parse(data: Uint8Array, pts: number, dts: number): AccessUnit | null {
    const nals = splitNals(data);
    const kept: Uint8Array[] = [];
    let keyframe = false;
    let hasSlice = false;
    let recoveryPoint = false;
    for (const nal of nals) {
      const type = nal[0] & 0x1f;
      switch (type) {
        case 9: // AUD
          continue;
        case 7: {
          if (!this.sps || !equalBytes(this.sps.raw, nal)) {
            this.sps = parseSps(nal.slice());
            this.configVersion++;
          }
          break;
        }
        case 8: {
          if (!this.pps.some((p) => equalBytes(p, nal))) {
            // Keep the latest PPS for each id; Blu-ray streams normally use a single one.
            this.pps = [nal.slice()];
            this.configVersion++;
          }
          break;
        }
        case 6:
          if (seiPayloadTypes(nal).includes(6)) {
            recoveryPoint = true;
            this.usesRecoveryPoints = true;
          }
          break;
        case 5:
          keyframe = true;
          hasSlice = true;
          break;
        case 1:
          // Blu-ray GOPs start with non-IDR I-frames marked by a recovery point SEI. Other I-frames
          // (e.g. at scene cuts) may be followed by frames referencing earlier pictures, so they only
          // count as sync points in streams that do not use recovery points at all.
          if (!hasSlice && sliceType(nal) % 5 === 2 && (recoveryPoint || !this.usesRecoveryPoints)) keyframe = true;
          hasSlice = true;
          break;
      }
      kept.push(nal);
    }
    if (!hasSlice) return null;
    return { pts, dts, keyframe, nals: kept };
  }
}

/** Payload types contained in an SEI NAL unit. */
export function seiPayloadTypes(nal: Uint8Array): number[] {
  const b = unescapeRbsp(nal.subarray(0, Math.min(nal.length, 512)));
  const types: number[] = [];
  let i = 1;
  while (i + 2 <= b.length && b[i] !== 0x80) {
    let type = 0;
    while (b[i] === 0xff) (type += 255), i++;
    type += b[i++];
    let size = 0;
    while (b[i] === 0xff) (size += 255), i++;
    size += b[i++];
    types.push(type);
    i += size;
  }
  return types;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
