/**
 * Blu-ray LPCM (stream type 0x80): each PES payload starts with a 4-byte header followed by
 * big-endian, channel-interleaved PCM samples.
 */

export interface LpcmFormat {
  channels: number;
  /** Channels actually stored (odd counts are padded to even). */
  storedChannels: number;
  sampleRate: number;
  /** Bits per sample as stored: 16 or 24 (20-bit audio is stored left-justified in 24 bits). */
  bitsPerSample: 16 | 24;
}

const CHANNELS: Record<number, number> = { 1: 1, 3: 2, 4: 3, 5: 3, 6: 4, 7: 4, 8: 5, 9: 6, 10: 7, 11: 8 };
const RATES: Record<number, number> = { 1: 48000, 4: 96000, 5: 192000 };

export function parseLpcmHeader(data: Uint8Array): LpcmFormat | null {
  if (data.length < 4) return null;
  const channels = CHANNELS[data[2] >> 4];
  const sampleRate = RATES[data[2] & 0x0f];
  const bitsCode = data[3] >> 6;
  if (!channels || !sampleRate || bitsCode === 0) return null;
  return {
    channels,
    storedChannels: channels + (channels & 1),
    sampleRate,
    bitsPerSample: bitsCode === 1 ? 16 : 24,
  };
}

export function lpcmDescription(f: LpcmFormat): string {
  const layout = f.channels === 1 ? '1.0' : f.channels === 2 ? '2.0' : f.channels === 6 ? '5.1' : f.channels === 8 ? '7.1' : `${f.channels}ch`;
  return `LPCM ${layout}`;
}

/** Number of samples per channel in a PES payload. */
export function lpcmSampleCount(data: Uint8Array, f: LpcmFormat): number {
  return Math.floor((data.length - 4) / (f.storedChannels * (f.bitsPerSample / 8)));
}

/**
 * Blu-ray channel order → FLAC/WAVE order, as indices into the stored channels.
 * Blu-ray 7.1 is L R C Ls Rs Lrs Rrs LFE; FLAC wants L R C LFE Lrs Rrs Ls Rs.
 */
export function channelMap(channels: number): number[] {
  if (channels === 8) return [0, 1, 2, 7, 5, 6, 3, 4];
  return Array.from({ length: channels }, (_, i) => i);
}
