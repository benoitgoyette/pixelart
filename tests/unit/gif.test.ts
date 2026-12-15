import { describe, expect, it } from 'vitest';
import { PixelDoc, RGBA } from '../../src/canvas';
import { encodeGif, frameDelays } from '../../src/gif';
import { BLUE, RED, docFromRows } from './helpers';

interface DecodedFrame {
  delay: number;
  disposal: number;
  /** '#rrggbb' per pixel, or null where transparent. */
  pixels: Array<string | null>;
}

/** A small strict GIF reader, so the encoder is checked against the format itself. */
function decodeGif(bytes: Uint8Array) {
  let at = 0;
  const byte = () => {
    if (at >= bytes.length) throw new Error('ran off the end of the file');
    return bytes[at++];
  };
  const u16 = () => byte() | (byte() << 8);
  const text = (length: number) =>
    Array.from({ length }, () => String.fromCharCode(byte())).join('');
  const table = (flags: number) =>
    Array.from(
      { length: 2 << (flags & 7) },
      () => '#' + [byte(), byte(), byte()].map((c) => c.toString(16).padStart(2, '0')).join(''),
    );
  const blocks = () => {
    const data: number[] = [];
    for (let length = byte(); length > 0; length = byte()) {
      for (let i = 0; i < length; i++) data.push(byte());
    }
    return data;
  };

  expect(text(6)).toBe('GIF89a');
  const width = u16();
  const height = u16();
  const flags = byte();
  byte();
  byte();
  const globalTable = flags & 0x80 ? table(flags) : null;

  const frames: DecodedFrame[] = [];
  let loops: number | null = null;
  let control = { disposal: 0, delay: 0, transparent: -1 };
  for (;;) {
    const marker = byte();
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = byte();
      const data = blocks();
      if (label === 0xf9) {
        control = {
          disposal: (data[0] >> 2) & 7,
          delay: data[1] | (data[2] << 8),
          transparent: data[0] & 1 ? data[3] : -1,
        };
      } else if (label === 0xff) {
        loops = data[12] | (data[13] << 8);
      }
      continue;
    }

    expect(marker).toBe(0x2c);
    expect([u16(), u16(), u16(), u16()]).toEqual([0, 0, width, height]);
    const local = byte();
    const colors = local & 0x80 ? table(local) : globalTable!;
    const minCodeSize = byte();
    const indices = unpack(blocks(), minCodeSize);
    expect(indices.length).toBe(width * height);
    frames.push({
      delay: control.delay,
      disposal: control.disposal,
      pixels: indices.map((i) => (i === control.transparent ? null : colors[i])),
    });
  }
  expect(at).toBe(bytes.length);
  return { width, height, loops, frames, globalTable };
}

function unpack(data: number[], minCodeSize: number): number[] {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let entries: number[][] = [];
  let size = 0;
  const reset = () => {
    entries = Array.from({ length: end + 1 }, (_, i) => (i < clear ? [i] : []));
    size = minCodeSize + 1;
  };
  reset();

  const out: number[] = [];
  let previous: number[] | null = null;
  let bit = 0;
  for (;;) {
    if (bit + size > data.length * 8) throw new Error('no end code');
    let code = 0;
    for (let i = 0; i < size; i++, bit++) code |= ((data[bit >> 3] >> (bit & 7)) & 1) << i;

    if (code === end) return out;
    if (code === clear) {
      reset();
      previous = null;
      continue;
    }
    if (code > entries.length || (code === entries.length && !previous)) {
      throw new Error(`bad code ${code}`);
    }
    const entry: number[] = entries[code] ?? [...previous!, previous![0]];
    for (const index of entry) out.push(index);
    if (previous && entries.length < 4096) {
      entries.push([...previous, entry[0]]);
      if (entries.length === 1 << size && size < 12) size++;
    }
    previous = entry;
  }
}

const hex = ([r, g, b]: RGBA) =>
  '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');

/** What a doc should decode to at 1x with no background. */
const expected = (doc: PixelDoc) =>
  Array.from({ length: doc.width * doc.height }, (_, i) => {
    const color = doc.get(i % doc.width, Math.floor(i / doc.width));
    return color[3] === 0 ? null : hex(color);
  });

/** Repeatable noise: every pixel one of `colors` colors. */
function noise(size: number, colors: number, seed = 1): PixelDoc {
  const doc = new PixelDoc(size, size);
  let state = seed;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      const pick = (state >> 8) % colors;
      doc.set(x, y, [pick & 0xff, (pick >> 8) * 16, 128, 255]);
    }
  }
  return doc;
}

const options = { scale: 1, fps: 10, background: null };

describe('encodeGif', () => {
  it('keeps every frame, in order, with transparency', () => {
    const docs = [docFromRows(['#..', '.#.']), docFromRows(['..#', '###'], BLUE)];
    const gif = decodeGif(encodeGif(docs, options));

    expect([gif.width, gif.height]).toEqual([3, 2]);
    expect(gif.loops).toBe(0); // forever
    expect(gif.frames.map((f) => f.pixels)).toEqual(docs.map(expected));
    // Each frame is wiped before the next, or old pixels show through the gaps.
    expect(gif.frames.map((f) => f.disposal)).toEqual([2, 2]);
  });

  it('keeps opaque black apart from transparent', () => {
    const doc = docFromRows(['#.'], [0, 0, 0, 255]);
    expect(decodeGif(encodeGif([doc], options)).frames[0].pixels).toEqual(['#000000', null]);
  });

  it('paints the background behind empty pixels', () => {
    const gif = decodeGif(
      encodeGif([docFromRows(['#.'])], { ...options, background: [255, 255, 255, 255] }),
    );
    expect(gif.frames[0].pixels).toEqual([hex(RED), '#ffffff']);
  });

  it('enlarges with hard edges', () => {
    const gif = decodeGif(encodeGif([docFromRows(['#.', '.#'])], { ...options, scale: 2 }));
    expect([gif.width, gif.height]).toEqual([4, 4]);
    expect(gif.frames[0].pixels.map((p) => (p ? '#' : '.')).join('')).toBe('##..##....##..##');
  });

  it('encodes a blank frame', () => {
    const doc = new PixelDoc(16, 16);
    expect(decodeGif(encodeGif([doc], options)).frames[0].pixels).toEqual(expected(doc));
  });

  // Noise fills the LZW dictionary, crossing every code width and the reset.
  it.each([2, 3, 4, 5, 16, 17, 200, 255])('is lossless with %i colors', (colors) => {
    const doc = noise(128, colors);
    const gif = decodeGif(encodeGif([doc], options));
    expect(gif.frames[0].pixels).toEqual(expected(doc));
  });

  // Ending exactly as a code width changes is where encoders and decoders part ways.
  it('ends cleanly whatever the pixel count', () => {
    for (let width = 1; width <= 300; width++) {
      const doc = new PixelDoc(width, 1);
      for (let x = 0; x < width; x++) doc.set(x, 0, (x * x) % 7 < 3 ? RED : BLUE);
      expect(decodeGif(encodeGif([doc], options)).frames[0].pixels).toEqual(expected(doc));
    }
  });

  it('gives frames their own tables when their colors do not fit in one', () => {
    const docs = [noise(32, 200), noise(32, 200)];
    for (let i = 2; i < docs[1].data.length; i += 4) docs[1].data[i] = 7; // all new colors
    const gif = decodeGif(encodeGif(docs, options));
    expect(gif.globalTable).toBeNull();
    expect(gif.frames.map((f) => f.pixels)).toEqual(docs.map(expected));
  });

  it('reduces a frame with too many colors, staying close to the original', () => {
    const doc = new PixelDoc(64, 64);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) doc.set(x, y, [x * 4, y * 4, 100, 255]);
    }
    doc.set(0, 0, [0, 0, 0, 0]);

    const { pixels } = decodeGif(encodeGif([doc], options)).frames[0];
    expect(pixels[0]).toBeNull();
    expect(new Set(pixels).size).toBeLessThanOrEqual(256);
    let worst = 0;
    pixels.forEach((pixel, i) => {
      if (pixel === null) return;
      const red = parseInt(pixel.slice(1, 3), 16);
      const green = parseInt(pixel.slice(3, 5), 16);
      worst = Math.max(worst, Math.abs(red - (i % 64) * 4), Math.abs(green - (i >> 6) * 4));
    });
    expect(worst).toBeLessThanOrEqual(16);
  });
});

describe('frameDelays', () => {
  it('rounds against the running clock, so the total never drifts', () => {
    expect(frameDelays(4, 4)).toEqual([25, 25, 25, 25]);
    expect(frameDelays(3, 12)).toEqual([8, 9, 8]);
    for (const fps of [4, 8, 12, 24]) {
      expect(frameDelays(fps * 2, fps).reduce((a, b) => a + b)).toBe(200);
    }
  });
});
