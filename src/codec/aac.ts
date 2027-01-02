/** AAC in ADTS framing (as carried in MPEG-TS): header parsing and the MP4 AudioSpecificConfig. */

export interface AdtsFrame {
  /** Audio object type (2 = AAC-LC). */
  objectType: number;
  sampleRateIndex: number;
  sampleRate: number;
  channelConfig: number;
  /** Header bytes (7, or 9 with CRC). */
  headerLength: number;
  /** Whole frame, header included. */
  frameLength: number;
  /** PCM samples per channel. */
  samples: number;
}

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export function isAdtsSync(b: Uint8Array, o = 0): boolean {
  return o + 1 < b.length && b[o] === 0xff && (b[o + 1] & 0xf6) === 0xf0;
}

/** Parses the ADTS header at `o`, or returns null if there is none (or it is truncated). */
export function parseAdts(b: Uint8Array, o = 0): AdtsFrame | null {
  if (o + 7 > b.length || !isAdtsSync(b, o)) return null;
  const protectionAbsent = b[o + 1] & 0x01;
  const objectType = (b[o + 2] >> 6) + 1;
  const sampleRateIndex = (b[o + 2] >> 2) & 0x0f;
  const sampleRate = RATES[sampleRateIndex];
  const channelConfig = ((b[o + 2] & 0x01) << 2) | (b[o + 3] >> 6);
  const frameLength = ((b[o + 3] & 0x03) << 11) | (b[o + 4] << 3) | (b[o + 5] >> 5);
  const blocks = (b[o + 6] & 0x03) + 1;
  const headerLength = protectionAbsent ? 7 : 9;
  if (!sampleRate || frameLength < headerLength) return null;
  return { objectType, sampleRateIndex, sampleRate, channelConfig, headerLength, frameLength, samples: 1024 * blocks };
}

/** MPEG-4 AudioSpecificConfig (2 bytes) for the `esds` box. */
export function audioSpecificConfig(f: AdtsFrame): Uint8Array {
  return new Uint8Array([(f.objectType << 3) | (f.sampleRateIndex >> 1), ((f.sampleRateIndex & 1) << 7) | (f.channelConfig << 3)]);
}

export function aacCodecString(f: AdtsFrame): string {
  return `mp4a.40.${f.objectType}`;
}

export function aacDescription(f: AdtsFrame): string {
  const ch = f.channelConfig === 1 ? 'mono' : f.channelConfig === 2 ? 'stereo' : f.channelConfig === 6 ? '5.1' : f.channelConfig === 7 ? '7.1' : `${f.channelConfig} ch`;
  return `AAC ${ch} ${f.sampleRate / 1000} kHz`;
}
