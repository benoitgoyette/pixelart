/*
 * pixelart — a browser-based pixel art editor
 * Copyright (C) 2026 Benoit Goyette
 *
 * Free software under the GNU General Public License v3 or later, without any
 * warranty. See the LICENSE file at the root of this repository.
 */

import { PixelDoc, RGBA } from './canvas';

/** A GIF color table tops out at 256 entries, the transparent one included. */
const MAX_COLORS = 256;
/** LZW codes are at most 12 bits wide. */
const MAX_CODES = 4096;

export interface GifOptions {
  /** Output pixels per art pixel. */
  scale: number;
  fps: number;
  /** Painted behind the art; null keeps empty pixels transparent. */
  background: RGBA | null;
}

/**
 * Per-frame delays in the hundredths of a second GIF counts in. Most rates don't
 * divide evenly (12 fps is 8.33), so each frame is rounded against the running
 * clock rather than on its own, which would drift from the preview.
 */
export function frameDelays(count: number, fps: number): number[] {
  const at = (index: number) => Math.round((index * 100) / fps);
  return Array.from({ length: count }, (_, index) => at(index + 1) - at(index));
}

/**
 * Encodes the frames as a GIF that loops forever. Colors are exact as long as a
 * frame has no more than a color table holds; past that — an imported photo, say —
 * the frame is reduced to the table size.
 */
export function encodeGif(
  docs: PixelDoc[],
  { scale, fps, background }: GifOptions,
): Uint8Array<ArrayBuffer> {
  if (docs.length === 0) throw new Error('no frames to export');

  const width = docs[0].width * scale;
  const height = docs[0].height * scale;
  const frames = docs.map((doc) => flatten(doc, background));
  const transparent = frames.some((frame) => frame.includes(CLEAR));

  // One table shared by every frame when their colors fit, else one per frame.
  const shared = buildTable(frames, transparent, false);

  const out = new ByteWriter();
  out.ascii('GIF89a');
  out.u16(width);
  out.u16(height);
  out.byte(shared ? 0x80 | 0x70 | (shared.bits - 1) : 0x70);
  out.byte(0); // background color index
  out.byte(0); // square pixels
  if (shared) writeTable(out, shared);

  // The de facto looping extension; a zero count means forever.
  out.bytes([0x21, 0xff, 11]);
  out.ascii('NETSCAPE2.0');
  out.bytes([3, 1, 0, 0, 0]);

  const delays = frameDelays(docs.length, fps);
  frames.forEach((frame, index) => {
    const table = shared ?? buildTable([frame], transparent, true)!;

    // With transparency each frame has to be wiped before the next is drawn,
    // or the old pixels would show through the new frame's gaps.
    const disposal = transparent ? 2 : 1;
    out.bytes([0x21, 0xf9, 4, (disposal << 2) | (transparent ? 1 : 0)]);
    out.u16(delays[index]);
    out.bytes([0, 0]); // transparent index, terminator

    out.byte(0x2c);
    out.u16(0);
    out.u16(0);
    out.u16(width);
    out.u16(height);
    out.byte(shared ? 0 : 0x80 | (table.bits - 1));
    if (!shared) writeTable(out, table);

    writeLzw(out, scaledIndices(frame, docs[0].width, scale, table), Math.max(2, table.bits));
  });

  out.byte(0x3b);
  return out.finish();
}

/** Marks a transparent pixel in a flattened frame; real colors are 0xRRGGBB. */
const CLEAR = -1;

/** One packed color per pixel. GIF has no partial alpha, so coverage is thresholded. */
function flatten(doc: PixelDoc, background: RGBA | null): Int32Array {
  const pixels = new Int32Array(doc.width * doc.height);
  for (let i = 0; i < pixels.length; i++) {
    const [r, g, b, a] = doc.data.subarray(i * 4, i * 4 + 4);
    if (background === null) {
      pixels[i] = a < 128 ? CLEAR : (r << 16) | (g << 8) | b;
    } else {
      const over = (top: number, under: number) => Math.round((top * a + under * (255 - a)) / 255);
      pixels[i] =
        (over(r, background[0]) << 16) | (over(g, background[1]) << 8) | over(b, background[2]);
    }
  }
  return pixels;
}

interface ColorTable {
  /** Packed colors in index order. Index 0 is the transparent one, if there is one. */
  colors: number[];
  /** Maps every color in the source pixels, CLEAR included, to its index. */
  indexOf: Map<number, number>;
  /** The table is stored padded to 2^bits entries. */
  bits: number;
}

/** Returns null when the colors don't fit and `reduce` doesn't allow merging them. */
function buildTable(
  frames: Int32Array[],
  transparent: boolean,
  reduce: boolean,
): ColorTable | null {
  const counts = new Map<number, number>();
  for (const frame of frames) {
    for (const color of frame) {
      if (color !== CLEAR) counts.set(color, (counts.get(color) ?? 0) + 1);
    }
  }

  const room = MAX_COLORS - (transparent ? 1 : 0);
  if (counts.size > room && !reduce) return null;

  const colors: number[] = [];
  const indexOf = new Map<number, number>();
  if (transparent) {
    indexOf.set(CLEAR, 0);
    colors.push(0);
  }
  const groups = counts.size > room ? medianCut(counts, room) : [...counts.keys()].map((c) => [c]);
  for (const group of groups) {
    for (const color of group) indexOf.set(color, colors.length);
    colors.push(average(group, counts));
  }

  const bits = Math.max(1, Math.ceil(Math.log2(colors.length)));
  return { colors, indexOf, bits };
}

const channel = (color: number, shift: number) => (color >> shift) & 0xff;

/** Splits the colors into `limit` groups, halving whichever spans the widest range. */
function medianCut(counts: Map<number, number>, limit: number): number[][] {
  const measure = (colors: number[]) => {
    let widest = { colors, shift: 0, range: -1 };
    for (const shift of [16, 8, 0]) {
      let low = 255;
      let high = 0;
      for (const color of colors) {
        low = Math.min(low, channel(color, shift));
        high = Math.max(high, channel(color, shift));
      }
      if (high - low > widest.range) widest = { colors, shift, range: high - low };
    }
    return widest;
  };

  const boxes = [measure([...counts.keys()])];
  while (boxes.length < limit) {
    let pick = 0;
    boxes.forEach((box, index) => {
      if (box.range > boxes[pick].range) pick = index;
    });
    const { colors, shift } = boxes[pick];
    colors.sort((a, b) => channel(a, shift) - channel(b, shift));

    // Split where half the pixels fall on each side, leaving neither side empty.
    const half = colors.reduce((sum, color) => sum + counts.get(color)!, 0) / 2;
    let cut = 1;
    let seen = counts.get(colors[0])!;
    while (cut < colors.length - 1 && seen < half) seen += counts.get(colors[cut++])!;

    boxes.splice(pick, 1, measure(colors.slice(0, cut)), measure(colors.slice(cut)));
  }
  return boxes.map((box) => box.colors);
}

/** The mean of a group, weighted by how many pixels use each color. */
function average(group: number[], counts: Map<number, number>): number {
  if (group.length === 1) return group[0];
  let [r, g, b, total] = [0, 0, 0, 0];
  for (const color of group) {
    const weight = counts.get(color)!;
    r += channel(color, 16) * weight;
    g += channel(color, 8) * weight;
    b += channel(color, 0) * weight;
    total += weight;
  }
  return (Math.round(r / total) << 16) | (Math.round(g / total) << 8) | Math.round(b / total);
}

/** Looks every pixel up in the table and enlarges the result nearest-neighbor. */
function scaledIndices(
  frame: Int32Array,
  width: number,
  scale: number,
  { indexOf }: ColorTable,
): Uint8Array {
  const rowLength = width * scale;
  const out = new Uint8Array(frame.length * scale * scale);
  for (let y = 0; y < frame.length / width; y++) {
    const start = y * scale * rowLength;
    for (let x = 0; x < width; x++) {
      const index = indexOf.get(frame[y * width + x])!;
      out.fill(index, start + x * scale, start + (x + 1) * scale);
    }
    for (let copy = 1; copy < scale; copy++) {
      out.copyWithin(start + copy * rowLength, start, start + rowLength);
    }
  }
  return out;
}

function writeTable(out: ByteWriter, { colors, bits }: ColorTable): void {
  for (let i = 0; i < 1 << bits; i++) {
    const color = colors[i] ?? 0;
    out.bytes([channel(color, 16), channel(color, 8), channel(color, 0)]);
  }
}

/** GIF's variable-width LZW, packed low bit first into length-prefixed blocks. */
function writeLzw(out: ByteWriter, indices: Uint8Array, minCodeSize: number): void {
  out.byte(minCodeSize);

  const clear = 1 << minCodeSize;
  const end = clear + 1;
  // Code for each (prefix, next index) pair; 0 is never a pair's code, so it means unset.
  const codes = new Uint16Array(MAX_CODES << 8);
  let next = end + 1;
  let size = minCodeSize + 1;

  const block: number[] = [];
  let pending = 0;
  let pendingBits = 0;
  const flushBlock = () => {
    out.byte(block.length);
    out.bytes(block);
    block.length = 0;
  };
  const pushByte = (value: number) => {
    block.push(value);
    if (block.length === 255) flushBlock();
  };
  const emit = (code: number) => {
    pending |= code << pendingBits;
    pendingBits += size;
    while (pendingBits >= 8) {
      pushByte(pending & 0xff);
      pending >>>= 8;
      pendingBits -= 8;
    }
  };

  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const key = (prefix << 8) | indices[i];
    if (codes[key] !== 0) {
      prefix = codes[key];
      continue;
    }

    emit(prefix);
    if (next < MAX_CODES) {
      if (next === 1 << size) size++;
      codes[key] = next++;
    } else {
      emit(clear);
      codes.fill(0);
      next = end + 1;
      size = minCodeSize + 1;
    }
    prefix = indices[i];
  }

  emit(prefix);
  // The decoder adds an entry for that last code too, and may widen because of it.
  if (next === 1 << size && size < 12) size++;
  emit(end);

  if (pendingBits > 0) pushByte(pending & 0xff);
  if (block.length > 0) flushBlock();
  out.byte(0);
}

/** A byte buffer that grows as it's written to. */
class ByteWriter {
  private buffer = new Uint8Array(4096);
  private length = 0;

  byte(value: number): void {
    if (this.length === this.buffer.length) {
      const bigger = new Uint8Array(this.buffer.length * 2);
      bigger.set(this.buffer);
      this.buffer = bigger;
    }
    this.buffer[this.length++] = value;
  }

  bytes(values: ArrayLike<number>): void {
    for (let i = 0; i < values.length; i++) this.byte(values[i]);
  }

  /** Little-endian, as GIF stores every multi-byte number. */
  u16(value: number): void {
    this.byte(value & 0xff);
    this.byte(value >> 8);
  }

  ascii(text: string): void {
    for (const letter of text) this.byte(letter.charCodeAt(0));
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.slice(0, this.length);
  }
}
