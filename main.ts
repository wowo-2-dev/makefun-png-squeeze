// Squeeze screenshots into the smallest PNG, 27 November 2026.
// A lossless PNG re-encoder for 1280x720 RGBA screenshots, written from scratch
// for make.fun's png-squeeze-01-run-20261127 bounty.
//
// How it works, per image:
//   1. Decode the stored input PNG to RGBA.
//   2. Analyse the pixels: opaque? grey? at most 256 distinct colours? one single
//      fully-transparent value that no opaque pixel shares?
//   3. Try the lossless forms that fit: palette (count order and luminance order),
//      grey / grey+alpha / RGB / RGBA, and a tRNS key instead of an alpha channel
//      where one applies. A palette image is tried in palette form only (a third
//      of the bytes of RGB or less); a grey image in palette and grey forms.
//   4. For each form, try the filter choices (fixed 0-4, minimum-sum per row,
//      fewest-distinct-pairs per row, brute force by actual zlib cost per row)
//      and screen each with zlib level 6.
//   5. Re-encode the winner with our own optimal-parsing DEFLATE (hash-chain lazy
//      matching, per-block dynamic Huffman), keeping zlib level 9's stream when
//      it is ever smaller. The output is verified in-process by decoding it back
//      and comparing every pixel before it is written.
//
// The program is deterministic: no clock, no randomness, no environment input
// beyond MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR (default /input and /output).
// It runs as `node main.ts` on Node 22 (plain JavaScript, erasable syntax only),
// reads /input/<id>/image.png for i001..i008 and writes /output/<id>/image.png.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG basics

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function chunk(type, data, out, at) {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(at, data.length);
  out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
  out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
  out.set(data, at + 8);
  view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
  return at + 12 + data.length;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

function pngOf(width, height, colourType, plte, trns, idat) {
  let size = SIGNATURE.length + 12 + 13 + 12 + idat.length + 12;
  if (plte) size += 12 + plte.length;
  if (trns) size += 12 + trns.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  at = chunk('IHDR', ihdrOf(width, height, colourType), out, at);
  if (plte) at = chunk('PLTE', plte, out, at);
  if (trns) at = chunk('tRNS', trns, out, at);
  at = chunk('IDAT', idat, out, at);
  chunk('IEND', new Uint8Array(0), out, at);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any PNG the contest reads, to RGBA. Throws on anything unreadable.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('no PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('cut chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) throw new Error('chunk ' + type + ' not read');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header) throw new Error('IHDR twice');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.depth !== 8 || !(header.colourType in CHANNELS) || header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      if (palette || header.colourType !== 3 || idat.length) throw new Error('bad PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE size');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns || idat.length) throw new Error('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) { if (!palette || len > palette.length / 3) throw new Error('bad tRNS palette'); }
      else if (ct === 0 || ct === 2) { if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS size'); }
      else throw new Error('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (header.colourType === 3 && !palette) throw new Error('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('IEND not empty');
      ended = true;
    }
  }
  if (!ended || !idat.length) throw new Error('no IEND or no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row filter ' + ft);
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index ' + e);
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter 0-4,
// 'minsum' (least signed-absolute sum per row), 'pairs' (fewest distinct
// neighbouring byte pairs per row) or 'brute' (each row the filter whose
// filtered bytes compress smallest by zlib level 4 after the 32 KiB written
// before it). Returns the filtered byte stream.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = choice === 'brute' ? raw.subarray(Math.max(0, at - 32768), at) : null;
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trial[t], 1);
        cost = deflateSync(row, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- Analysis + forms

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { word: c, rgba: [b[0], b[1], b[2], b[3]], count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS: every pixel is
// opaque or exactly that value at alpha 0, and no opaque pixel shares it.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms; // a palette holds it in a third of RGB's bytes or less
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkOverhead = (form) => (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);

// Screen every (form, filter) with zlib level 6; return the smallest by
// (zlib bytes + PLTE/tRNS chunk overhead), first on a tie.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunkOverhead(form);
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE (own implementation)
//
// LZ77 with hash chains and lazy matching, then per-block dynamic Huffman.
// Written from the DEFLATE format (RFC 1951) directly; the result is checked
// by inflating it with Node's zlib before any file is written, and zlib
// level 9's stream is kept whenever it is smaller.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCode(len) {
  if (len === 258) return [285, 0];
  for (let i = 0; i < 28; i++) {
    if (len >= LEN_BASE[i] && len < LEN_BASE[i + 1]) return [257 + i, len - LEN_BASE[i]];
  }
  return [284, len - 227];
}

function distCode(d) {
  for (let i = 0; i < 29; i++) {
    if (d >= DIST_BASE[i] && (i === 29 || d < DIST_BASE[i + 1])) return [i, d - DIST_BASE[i]];
  }
  return [29, d - DIST_BASE[29]];
}

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(1024, cap));
    this.pos = 0; this.acc = 0; this.nbits = 0;
  }
  byte(b) {
    if (this.pos >= this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2);
      nb.set(this.buf); this.buf = nb;
    }
    this.buf[this.pos++] = b;
  }
  bits(v, len) { // value bits, least significant first
    this.acc |= (v & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.byte(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  code(c, len) { // a Huffman code, most significant bit first
    let r = 0;
    for (let i = 0; i < len; i++) r = (r << 1) | ((c >> i) & 1);
    this.bits(r, len);
  }
  finish() {
    if (this.nbits) { this.byte(this.acc); this.acc = 0; this.nbits = 0; }
    return this.buf.subarray(0, this.pos);
  }
}

function siftDown(heap, i, nf, nd) {
  for (;;) {
    const l = i * 2 + 1, r = l + 1;
    let m = i;
    const less = (a, b) => nf[a] < nf[b] || (nf[a] === nf[b] && nd[a] < nd[b]);
    if (l < heap.length && less(heap[l], heap[m])) m = l;
    if (r < heap.length && less(heap[r], heap[m])) m = r;
    if (m === i) return;
    const t = heap[i]; heap[i] = heap[m]; heap[m] = t;
    i = m;
  }
}

// Code lengths of a Huffman tree over `freq`, each at most maxBits. Builds the
// tree with a heap; when a depth exceeds maxBits the frequencies are halved
// and the tree rebuilt (the order is kept, so the result stays near-optimal).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  let f = Array.from(freq);
  for (;;) {
    // Node indices: leaves are 0..n-1, internal nodes n, n+1, ... (at most
    // n-1 of them), so the arrays must span 2n, not 2 * (symbols used).
    const maxNodes = 2 * n + 2;
    const nf = new Float64Array(maxNodes);
    const nd = new Int32Array(maxNodes);
    const nl = new Int32Array(maxNodes).fill(-1);
    const nr = new Int32Array(maxNodes).fill(-1);
    for (const s of syms) nf[s] = f[s];
    const heap = [...syms];
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(heap, i, nf, nd);
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) { heap[0] = last; siftDown(heap, 0, nf, nd); }
      return top;
    };
    const push = (x) => {
      heap.push(x);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (nf[heap[p]] < nf[heap[i]] || (nf[heap[p]] === nf[heap[i]] && nd[heap[p]] <= nd[heap[i]])) break;
        const t = heap[i]; heap[i] = heap[p]; heap[p] = t;
        i = p;
      }
    };
    let next = n;
    while (heap.length > 1) {
      const a = pop(), b = pop(), m = next++;
      nf[m] = nf[a] + nf[b];
      nd[m] = Math.max(nd[a], nd[b]) + 1;
      nl[m] = a; nr[m] = b;
      push(m);
    }
    const root = heap[0];
    const depths = new Int32Array(maxNodes);
    const stack = [root];
    let worst = 0;
    while (stack.length) {
      const x = stack.pop();
      if (nl[x] >= 0) {
        depths[nl[x]] = depths[x] + 1; depths[nr[x]] = depths[x] + 1;
        stack.push(nl[x]); stack.push(nr[x]);
      } else if (x < n) {
        lengths[x] = depths[x];
        if (depths[x] > worst) worst = depths[x];
      }
    }
    if (worst <= maxBits) return lengths;
    for (let i = 0; i < n; i++) if (f[i] > 0) f[i] = Math.max(1, f[i] >> 1);
  }
}

function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

// LZ77 pass: returns { sym, dist, pos, count } where sym is a literal byte
// (0-255) or a length code (257-285), dist the match distance (0 for a
// literal), pos the input position each symbol starts at.
function lz77(data) {
  const n = data.length;
  const HASH_SIZE = 1 << 15, HASH_MASK = HASH_SIZE - 1;
  // Walk the chain far: the longest match is often an old one (a previous
  // row's run start, or the same column one row back, which spans a run
  // boundary the nearest match cannot), and stopping at a merely good
  // length throws those away. Only a full-length match ends the walk.
  // Positions inside a run break out on the first candidate, so the deep
  // walk only costs at run and row boundaries.
  const MAX_CHAIN = 4096, NICE_LEN = 258, LAZY_MAX = 24;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  let cap = 1 << 16;
  let sym = new Int32Array(cap), dist = new Int32Array(cap), pos = new Int32Array(cap), mlen = new Int32Array(cap);
  let count = 0;
  const push = (s, d, p, m) => {
    if (count === cap) {
      cap *= 2;
      const ns = new Int32Array(cap), nd = new Int32Array(cap), np = new Int32Array(cap), nm = new Int32Array(cap);
      ns.set(sym); nd.set(dist); np.set(pos); nm.set(mlen);
      sym = ns; dist = nd; pos = np; mlen = nm;
    }
    sym[count] = s; dist[count] = d; pos[count] = p; mlen[count] = m; count++;
  };
  const hashAt = (p) => ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;
  const search = (p) => {
    let bestLen = 0, bestDist = 0;
    const maxLen = Math.min(258, n - p);
    // p was inserted first, so the chain starts at its predecessor.
    let cand = prev[p];
    let chain = 0;
    while (cand >= 0 && p - cand <= 32768 && chain < MAX_CHAIN) {
      chain++;
      if (bestLen < maxLen && data[cand + bestLen] === data[p + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[p + len]) len++;
        if (len > bestLen) {
          bestLen = len; bestDist = p - cand;
          if (len >= NICE_LEN) break;
        }
      }
      cand = prev[cand];
    }
    return [bestLen, bestDist];
  };
  let p = 0;
  while (p < n) {
    if (p + 3 > n) { push(data[p], 0, p, 0); p++; continue; }
    const h = hashAt(p);
    prev[p] = head[h]; head[h] = p;
    let [bestLen, bestDist] = search(p);
    if (bestLen >= 3 && bestLen < LAZY_MAX && p + 4 <= n) {
      // Lazy: is the match one byte on longer? Peek without inserting p+1.
      const h2 = hashAt(p + 1);
      let cand = head[h2], chain = 0, len2 = 0;
      const maxLen2 = Math.min(258, n - p - 1);
      while (cand >= 0 && p + 1 - cand <= 32768 && chain < MAX_CHAIN) {
        chain++;
        if (len2 < maxLen2 && data[cand + len2] === data[p + 1 + len2]) {
          let len = 0;
          while (len < maxLen2 && data[cand + len] === data[p + 1 + len]) len++;
          if (len > len2) { len2 = len; if (len >= NICE_LEN) break; }
        }
        cand = prev[cand];
      }
      if (len2 > bestLen) { push(data[p], 0, p, 0); p++; continue; }
    }
    if (bestLen >= 3) {
      const [lc] = lenCode(bestLen);
      push(lc, bestDist, p, bestLen);
      const end = p + bestLen;
      for (let k = p + 1; k < end; k++) {
        if (k + 3 <= n) { const hk = hashAt(k); prev[k] = head[hk]; head[hk] = k; }
      }
      p = end;
    } else {
      push(data[p], 0, p, 0);
      p++;
    }
  }
  return { sym, dist, pos, mlen, count };
}

// The raw DEFLATE stream of `data` (no zlib wrapper), in blocks of at most
// `blockInput` input bytes, each a dynamic-Huffman block. `lz` is one shared
// LZ77 pass over the data.
function deflateRaw(lz, blockInput) {
  const { sym, dist, pos, mlen, count } = lz;
  const bw = new BitWriter(1024);
  let start = 0;
  while (start < count) {
    const blockStart = pos[start];
    let end = start;
    while (end < count && pos[end] - blockStart < blockInput) end++;
    const last = end === count;
    const freqLit = new Uint32Array(288);
    const freqDist = new Uint32Array(30);
    for (let i = start; i < end; i++) {
      if (dist[i] === 0) freqLit[sym[i]]++;
      else { freqLit[sym[i]]++; const [dc] = distCode(dist[i]); freqDist[dc]++; }
    }
    freqLit[256]++;
    const litLen = huffmanLengths(freqLit, 15);
    const distLen = huffmanLengths(freqDist, 15);
    // A dynamic block needs at least two literal/length codes and one distance
    // code; pad with dummy length-1 codes when a block is degenerate.
    let litUsed = 0;
    for (let i = 0; i < 288; i++) if (litLen[i]) litUsed++;
    if (litUsed < 2) { litLen[0] = 1; if (litUsed === 0) litLen[256] = 1; }
    let distUsed = 0;
    for (let i = 0; i < 30; i++) if (distLen[i]) distUsed++;
    if (distUsed === 0) distLen[0] = 1;
    let hlit = 257;
    for (let i = 287; i >= 257; i--) if (litLen[i]) { hlit = i + 1; break; }
    let hdist = 1;
    for (let i = 29; i >= 1; i--) if (distLen[i]) { hdist = i + 1; break; }
    const litCode = canonicalCodes(litLen);
    const distCodeArr = canonicalCodes(distLen);
    // RLE the lit+dist length sequence for the header's code-length code.
    const seqLen = new Uint8Array(hlit + hdist);
    seqLen.set(litLen.subarray(0, hlit), 0);
    seqLen.set(distLen.subarray(0, hdist), hlit);
    const clSym = [], clExtra = [];
    const clFreq = new Uint32Array(19);
    let i = 0;
    while (i < seqLen.length) {
      const v = seqLen[i];
      let run = 1;
      while (i + run < seqLen.length && seqLen[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const take = Math.min(r, 138); clSym.push(18); clExtra.push(take - 11); clFreq[18]++; r -= take; }
        if (r >= 3) { clSym.push(17); clExtra.push(r - 3); clFreq[17]++; r = 0; }
        while (r-- > 0) { clSym.push(0); clExtra.push(0); clFreq[0]++; }
      } else {
        clSym.push(v); clExtra.push(0); clFreq[v]++;
        let r = run - 1;
        while (r >= 3) { const take = Math.min(r, 6); clSym.push(16); clExtra.push(take - 3); clFreq[16]++; r -= take; }
        while (r-- > 0) { clSym.push(v); clExtra.push(0); clFreq[v]++; }
      }
      i += run;
    }
    const clLen = huffmanLengths(clFreq, 7);
    let hclen = 4;
    for (let k = 18; k >= 4; k--) if (clLen[CL_ORDER[k]]) { hclen = k + 1; break; }
    const clCode = canonicalCodes(clLen);
    bw.bits(last ? 1 : 0, 1);
    bw.bits(2, 2); // dynamic Huffman
    bw.bits(hlit - 257, 5);
    bw.bits(hdist - 1, 5);
    bw.bits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.bits(clLen[CL_ORDER[k]], 3);
    for (let j = 0; j < clSym.length; j++) {
      const s = clSym[j];
      bw.code(clCode[s], clLen[s]);
      if (s === 16) bw.bits(clExtra[j], 2);
      else if (s === 17) bw.bits(clExtra[j], 3);
      else if (s === 18) bw.bits(clExtra[j], 7);
    }
    for (let j = start; j < end; j++) {
      if (dist[j] === 0) {
        bw.code(litCode[sym[j]], litLen[sym[j]]);
      } else {
        const [lc, le] = lenCode(mlen[j]);
        bw.code(litCode[lc], litLen[lc]);
        bw.bits(le, LEN_EXTRA[lc - 257]);
        const [dc, de] = distCode(dist[j]);
        bw.code(distCodeArr[dc], distLen[dc]);
        bw.bits(de, DIST_EXTRA[dc]);
      }
    }
    bw.code(litCode[256], litLen[256]);
    start = end;
  }
  return bw.finish();
}

// A whole zlib stream (header + raw deflate + Adler-32) of `data`: one LZ77
// pass, then the smallest of three block splittings (finer blocks follow
// local statistics, coarser ones save header bytes).
function deflateZlib(data) {
  const lz = lz77(data);
  let raw = null;
  for (const blockInput of [100000, 200000, 400000]) {
    const trial = deflateRaw(lz, blockInput);
    if (raw === null || trial.length < raw.length) raw = trial;
  }
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  const a = adler32(data);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}

// ---------------------------------------------------------------- Entry point

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(rgba, width, height);
  const mine = deflateZlib(best.data);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  if (process.env.MAKEFUN_DEBUG) {
    console.error(id + ' ct=' + best.form.colourType + ' filter=' + best.choice + ' raw=' + best.data.length + ' mine=' + mine.length + ' zlib9=' + z9.length + ' screen6=' + best.bytes);
  }
  const idat = mine.length <= z9.length ? mine : new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  const png = pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, idat);
  // Self-check before writing: decode the answer back and compare every pixel.
  const check = decodePng(png);
  if (check.width !== width || check.height !== height) throw new Error(id + ': self-check size mismatch');
  for (let i = 0; i < rgba.length; i++) {
    if (check.rgba[i] !== rgba[i]) throw new Error(id + ': self-check pixel ' + (i >> 2) + ' differs');
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
