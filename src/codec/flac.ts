/**
 * Minimal FLAC writer producing *verbatim* (uncompressed) frames. This is a lossless,
 * very cheap way to carry PCM through Media Source Extensions, which accept FLAC in MP4
 * but not raw PCM.
 */

import { channelMap, type LpcmFormat } from './lpcm';

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c8 = i;
  let c16 = i << 8;
  for (let j = 0; j < 8; j++) {
    c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
    c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
  }
  CRC8[i] = c8;
  CRC16[i] = c16;
}

function crc8(b: Uint8Array, end: number): number {
  let c = 0;
  for (let i = 0; i < end; i++) c = CRC8[c ^ b[i]];
  return c;
}

function crc16(b: Uint8Array, end: number): number {
  let c = 0;
  for (let i = 0; i < end; i++) c = ((c << 8) & 0xffff) ^ CRC16[(c >> 8) ^ b[i]];
  return c;
}

const RATE_CODES: Record<number, number> = { 44100: 9, 48000: 10, 96000: 11, 192000: 3, 32000: 8 };

/** STREAMINFO metadata block body (34 bytes). */
export function streamInfo(f: LpcmFormat, maxBlock = 65535): Uint8Array {
  const b = new Uint8Array(34);
  b[0] = 0;
  b[1] = 16; // min block size 16
  b[2] = maxBlock >> 8;
  b[3] = maxBlock & 0xff;
  // min/max frame size unknown (0)
  const sr = f.sampleRate;
  b[10] = (sr >> 12) & 0xff;
  b[11] = (sr >> 4) & 0xff;
  b[12] = ((sr & 0x0f) << 4) | ((f.channels - 1) << 1) | (((f.bitsPerSample - 1) >> 4) & 1);
  b[13] = ((f.bitsPerSample - 1) & 0x0f) << 4; // total samples unknown
  return b;
}

/** UTF-8-like variable length coding used for FLAC frame/sample numbers (up to 36 bits). */
function codedNumber(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  let len = 2;
  while (n >= 2 ** (5 * len + 1)) len++;
  for (let i = len - 1; i > 0; i--) {
    bytes.unshift(0x80 | (n % 64));
    n = Math.floor(n / 64);
  }
  bytes.unshift(((0xff00 >> len) & 0xff) | n);
  return bytes;
}

/**
 * Builds one FLAC frame (variable block-size strategy) from a Blu-ray LPCM payload
 * (header already stripped). `sampleNumber` is the index of the first sample in the stream.
 */
export function lpcmToFlacFrame(pcm: Uint8Array, f: LpcmFormat, samples: number, sampleNumber: number): Uint8Array {
  const bytesPerSample = f.bitsPerSample / 8;
  const map = channelMap(f.channels);
  const headerMax = 4 + 7 + 2 + 1;
  const frame = new Uint8Array(headerMax + f.channels * (1 + samples * bytesPerSample) + 2);
  let o = 0;
  frame[o++] = 0xff;
  frame[o++] = 0xf9; // sync + variable blocksize
  frame[o++] = (0x7 << 4) | (RATE_CODES[f.sampleRate] ?? 0); // 16-bit (blocksize-1) at end of header
  frame[o++] = ((f.channels - 1) << 4) | ((f.bitsPerSample === 16 ? 4 : 6) << 1);
  for (const b of codedNumber(sampleNumber)) frame[o++] = b;
  frame[o++] = (samples - 1) >> 8;
  frame[o++] = (samples - 1) & 0xff;
  frame[o] = crc8(frame, o);
  o++;

  const stride = f.storedChannels * bytesPerSample;
  for (let c = 0; c < f.channels; c++) {
    frame[o++] = 0x02; // verbatim subframe, no wasted bits
    let src = map[c] * bytesPerSample;
    if (bytesPerSample === 2) {
      for (let s = 0; s < samples; s++, src += stride) {
        frame[o++] = pcm[src];
        frame[o++] = pcm[src + 1];
      }
    } else {
      for (let s = 0; s < samples; s++, src += stride) {
        frame[o++] = pcm[src];
        frame[o++] = pcm[src + 1];
        frame[o++] = pcm[src + 2];
      }
    }
  }
  const crc = crc16(frame, o);
  frame[o++] = crc >> 8;
  frame[o++] = crc & 0xff;
  return frame.subarray(0, o);
}
