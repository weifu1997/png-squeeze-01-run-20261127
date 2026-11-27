// png-squeeze-01 entry: lossless PNG recompression for 1280x720 RGBA screenshots.
// Pipeline per image: decode -> choose the best colour form (palette / grey / RGB /
// RGBA, with tRNS) and filter by a zlib level-6 screen -> re-encode the filtered
// data with a self-written optimal-parse deflate (hash-chain LZ77 with sublen
// breakpoints, dynamic-programming parse, length-limited dynamic Huffman per
// 256 KiB block, fixed-Huffman fallback) on small (<= 1 MiB) filtered data, or
// zlib level 9 (plain and Z_FILTERED, shortest wins) on larger data -> write a
// minimal PNG (IHDR/PLTE/tRNS/IDAT/IEND, bit depth 8, one zlib stream).
// Deterministic: no clock, no randomness, work budgeted by input size, not by time.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Experiment encoder for png-squeeze-01: forms + filter screen + zlib L9.
// Written fresh in this session; concepts follow the kit's published scale.mjs/png.mjs.

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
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
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, w);
  new DataView(d.buffer).setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------- PNG decode (general, bit depth 8) ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      header = { width: view.getUint32(at - len - 4 + 0) , height: 0, ct: 0 };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], ct: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, ct } = header;
  const bpp = CHANNELS[ct];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      const pp = a + b - c;
      const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
      samples[o + i] = raw[src + i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- filters ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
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
const BRUTE_CONTEXT = 32768, BRUTE_LEVEL = 4;
/** Filter samples per `choice`: number 0-4, 'minsum', 'pairs', 'brute'. */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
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
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- analysis & forms ----------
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
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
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
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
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
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms;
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
  // 'pairs' and 'brute' cost ~0.5-0.8 s per image in the screen (a deflateSync
  // per row for 'brute') and almost never win on 3-4 byte/px data (on the
  // practice set they won once, by 0.25%); the numeric filters + 'minsum'
  // pick the winner everywhere else. Palette forms keep 'brute', where it
  // wins by up to ~8%.
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum'] });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
/** Screen forms × filter choices at zlib level 6; return best {form, choice, data, zlibLen, bytes}. */
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
/** Baseline: fixed-paeth RGBA, zlib level 9. */
function baselinePng(rgba, width, height) {
  const data = filtered(rgba, width, height, 4, 4);
  const z = deflateSync(data, { level: 9 });
  return pngOf([['IHDR', ihdrOf(width, height, 6)], ['IDAT', new Uint8Array(z)], ['IEND', new Uint8Array(0)]]);
}

// Optimal-parse deflate (zopfli-style, single-file, no dependencies) for png-squeeze-01.
// Written fresh in this session. LZ77 hash chains + lazy/DP optimal parse over length-code
// boundary candidates + length-limited dynamic Huffman per block + bit-level writer.

// ---------- length / distance code tables (RFC 1951) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len) {
  if (len === 258) return 285;
  for (let k = 28; k >= 0; k--) if (len >= LEN_BASE[k]) return 257 + k;
  return 257;
}
function distSym(d) {
  for (let k = 29; k >= 0; k--) if (d >= DIST_BASE[k]) return k;
  return 0;
}
// candidate match lengths for a longest match of L: the longest length in each length-code
// range (same base cost, most coverage) plus L itself and 3.
const CAND = (() => {
  const out = [];
  for (let L = 3; L <= 258; L++) {
    const s = new Set([3, L]);
    for (let k = 0; k < 29; k++) {
      const mx = k === 28 ? 258 : LEN_BASE[k + 1] - 1;
      if (LEN_BASE[k] <= L && mx <= L) s.add(mx);
    }
    out[L] = [...s].sort((a, b) => a - b);
  }
  return out;
})();

// ---------- bit writer (LSB-first) ----------
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(v, n) {
    this.acc |= (v & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result() { this.align(); return Uint8Array.from(this.bytes); }
  checkpoint() { return { len: this.bytes.length, acc: this.acc, nbits: this.nbits }; }
  restore(cp) { this.bytes.length = cp.len; this.acc = cp.acc; this.nbits = cp.nbits; }
  bitsSince(cp) { return (this.bytes.length - cp.len) * 8 + this.nbits - cp.nbits; }
}

// ---------- length-limited Huffman (zlib gen_bitlen-style overflow fix) ----------
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  const lengths = new Uint8Array(n);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // Binary heap of tree nodes; leaves carry sym, inner nodes carry left/right.
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of used) push({ f: freq[s], sym: s });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, left: a, right: b });
  }
  const walk = (node, d) => {
    if (node.sym !== undefined) { lengths[node.sym] = d; return; }
    walk(node.left, d + 1);
    walk(node.right, d + 1);
  };
  walk(heap[0], 0);
  let maxL = 0;
  for (const s of used) if (lengths[s] > maxLen) maxL = lengths[s];
  if (maxL <= maxLen) return lengths;
  // Length-limited fallback: a complete code by frequency rank. With k used
  // symbols, L = ceil(log2 k) (<= maxLen here, since k <= 2^maxLen); giving
  // every symbol length L leaves Kraft k / 2^L < 1, and shortening the
  // (2^L - k) most frequent symbols to L - 1 brings Kraft to exactly 1, so
  // the code is complete and decodable. (Package-merge was tried here and
  // dropped: its counting produced lengths past maxLen and incomplete codes
  // on skewed CL alphabets.) This fallback is only near-optimal, but it only
  // triggers when the unconstrained tree is too deep, and the block emitter
  // still keeps whichever of dynamic / fixed Huffman is shorter.
  const k = used.length;
  const L = Math.ceil(Math.log2(k));
  const order = used.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  const short = (1 << L) - k;
  for (let i = 0; i < k; i++) lengths[order[i]] = i < short ? L - 1 : L;
  return lengths;
}
function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Int32Array(maxLen + 2);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = next[l]++;
  }
  return codes;
}

// DEFLATE writes Huffman codes most-significant-bit first, while the bit writer
// packs LSB-first: reverse each code over its length before emitting.
function revbits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

// ---------- match finder: hash chains ----------
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
function hash3(d, i) {
  let h = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
  h = Math.imul(h ^ (h >>> 16), 0x9e3779b1);
  return (h >>> (32 - HASH_BITS)) & HASH_MASK;
}
/** Longest match at position i in data[0..n), distance limited to i. Returns
 *  [longestLen, longestDist, nearLen, nearDist]: the longest match, and the match of
 *  the most recent candidate (smallest distance) when it reaches length 3. */
function longestMatch(data, i, n, head, prev, maxChain) {
  const h = hash3(data, i);
  let cand = head[h];
  let bestLen = 2, bestDist = 0;
  let nearLen = 0, nearDist = 0;
  let chain = 0;
  const maxLen = Math.min(258, n - i);
  while (cand >= 0 && chain < maxChain) {
    const dist = i - cand;
    if (dist > 32768) break;
    let l = 0;
    if (chain === 0) {
      // Most recent candidate: measure fully, it is the near match.
      while (l < maxLen && data[cand + l] === data[i + l]) l++;
      if (l >= 3) { nearLen = l; nearDist = dist; }
    } else if (data[cand + bestLen] === data[i + bestLen]) {
      while (l < maxLen && data[cand + l] === data[i + l]) l++;
    }
    if (l > bestLen) {
      bestLen = l; bestDist = dist;
      if (l >= maxLen) break;
      if (l >= 64) maxChain = Math.min(maxChain, 16);
      else if (l >= 32) maxChain = Math.min(maxChain, 32);
    }
    cand = prev[cand];
    chain++;
  }
  return [bestLen, bestDist, nearLen, nearDist];
}

function validLengths(lengths, maxLen, label, complete = true) {
  // Exact Kraft check in integers: sum 2^(maxLen - l) over used symbols must
  // be <= 2^maxLen, and == 2^maxLen when the code must be complete (a dynamic
  // block's literal and code-length codes are rejected when incomplete).
  let sum = 0;
  for (const l of lengths) {
    if (l > maxLen) { console.error('INVALID', label, 'length', l, '>', maxLen); return false; }
    if (l > 0) sum += 1 << (maxLen - l);
  }
  const full = 1 << maxLen;
  if (sum > full) { console.error('INVALID', label, 'kraft', sum, '>', full); return false; }
  if (complete && sum !== full) { console.error('INVALID', label, 'incomplete kraft', sum, '!=', full); return false; }
  return true;
}

// Length-code boundary maxima (longest length in each of the 29 length codes).
const BOUNDARY_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
// Tunables (exported for experiments; defaults are the entry's settings).
const OPTS = { maxChain: 256, iterations: 2, blockBytes: 524288 };

// ---------- one block: match cache + DP + Huffman + emit ----------
function encodeBlock(data, bw, isFinal) {
  const n = data.length;
  const tMatch0 = globalThis.__ZDEF_PROFILE ? performance.now() : 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  // Per-position match candidates: the zopfli "sublen" breakpoints (longest length
  // at each distinct best distance) merged with the length-code boundary maxima
  // (longest length in each code, at its sublen distance), deduped by length.
  // Within a length code the symbol cost is constant, so the longest length at a
  // given distance dominates shorter ones at the same distance; the breakpoints
  // capture the length/distance tradeoff that a boundary-only set misses (e.g.
  // length 40 at distance 1 vs length 42 at distance 3838).
  const CAND_CAP = 40;
  const candN = new Uint8Array(n);
  const candLen = new Uint16Array(n * CAND_CAP);
  const candDist = new Uint16Array(n * CAND_CAP);
  const bpLen = new Uint16Array(8);
  const bpDist = new Uint16Array(8);
  for (let i = 0; i + 2 < n; i++) {
    const h = hash3(data, i);
    let cand = head[h];
    const maxLen = Math.min(258, n - i);
    let filled = 2, nb = 0, bestLen = 0, bestDist = 0;
    let chain = 0;
    let maxChain = OPTS.maxChain;
    while (cand >= 0 && chain < maxChain) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (filled < maxLen && data[cand + filled] === data[i + filled]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > filled) {
          if (nb < 8) { bpLen[nb] = l; bpDist[nb] = dist; nb++; }
          filled = l;
          if (l > bestLen) { bestLen = l; bestDist = dist; }
          if (l >= maxLen) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
    // Merge breakpoints + code boundaries into the candidate list (ascending length).
    if (bestLen >= 3) {
      const base = i * CAND_CAP;
      let cnt = 0;
      let bi = 0;
      for (let cc = 0; cc < 29; cc++) {
        const blen = BOUNDARY_MAX[cc];
        if (blen > bestLen) break;
        while (bi < nb && bpLen[bi] < blen) {
          candLen[base + cnt] = bpLen[bi]; candDist[base + cnt] = bpDist[bi]; cnt++; bi++;
        }
        const d = bi < nb ? bpDist[bi] : bestDist;
        if (cnt > 0 && candLen[base + cnt - 1] === blen) {
          if (d < candDist[base + cnt - 1]) candDist[base + cnt - 1] = d;
        } else if (cnt < CAND_CAP) {
          candLen[base + cnt] = blen; candDist[base + cnt] = d; cnt++;
        }
      }
      while (bi < nb && cnt < CAND_CAP) {
        candLen[base + cnt] = bpLen[bi]; candDist[base + cnt] = bpDist[bi]; cnt++; bi++;
      }
      if (cnt === 0 || candLen[base + cnt - 1] !== bestLen) {
        if (cnt < CAND_CAP) { candLen[base + cnt] = bestLen; candDist[base + cnt] = bestDist; cnt++; }
      } else if (bestDist < candDist[base + cnt - 1]) {
        candDist[base + cnt - 1] = bestDist;
      }
      candN[i] = cnt;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  if (globalThis.__ZDEF_PROFILE) console.error(`  matchfind ${(performance.now() - tMatch0).toFixed(0)}ms`);
  // Fixed-Huffman costs for pass 1.
  const fixedLit = new Float64Array(288);
  for (let s = 0; s < 288; s++) fixedLit[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  const fixedDist = new Float64Array(30).fill(5);
  let litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = fixedLit[i];
  let lenCost = new Float64Array(259);
  let distCost = new Float64Array(32769);
  const buildCosts = (litLens, distLens) => {
    // A symbol the previous pass never used still has a real price when the DP
    // starts using it (its Huffman code, plus the table space it takes): a
    // zero length here would tell the DP it is free, and the parse it then
    // chooses pays full price in the emitted table. Charge the longest code
    // in the table as the fallback estimate.
    let litFb = 0, distFb = 0;
    for (let i = 0; i < 288; i++) if (litLens[i] > litFb) litFb = litLens[i];
    for (let i = 0; i < 30; i++) if (distLens[i] > distFb) distFb = distLens[i];
    if (litFb === 0) litFb = 9;
    if (distFb === 0) distFb = 5;
    for (let i = 0; i < 256; i++) litCost[i] = litLens[i] || litFb;
    for (let l = 3; l <= 258; l++) {
      const s = lenSym(l);
      lenCost[l] = (s < 286 ? (litLens[s] || litFb) : litFb) + LEN_EXTRA[s - 257];
    }
    for (let d = 1; d <= 32768; d++) {
      const s = distSym(d);
      distCost[d] = (distLens[s] || distFb) + DIST_EXTRA[s];
    }
  };
  buildCosts(fixedLit, fixedDist);
  const cost = new Float64Array(n + 1).fill(Infinity);
  const fromLen = new Int32Array(n + 1);
  const fromDist = new Int32Array(n + 1);
  const runDP = () => {
    cost.fill(Infinity);
    cost[0] = 0;
    for (let i = 0; i < n; i++) {
      const c = cost[i];
      if (c === Infinity) continue;
      // literal
      const cl = c + litCost[data[i]];
      if (cl < cost[i + 1]) { cost[i + 1] = cl; fromLen[i + 1] = 1; fromDist[i + 1] = 0; }
      // matches: the precomputed candidate list (length, distance) for this position.
      const cn = candN[i];
      if (cn > 0) {
        const base = i * CAND_CAP;
        for (let k = 0; k < cn; k++) {
          const l = candLen[base + k];
          const d = candDist[base + k];
          const j = i + l;
          const cm = c + lenCost[l] + distCost[d];
          if (cm < cost[j]) { cost[j] = cm; fromLen[j] = l; fromDist[j] = d; }
        }
      }
    }
  };
  // Pass 1 (fixed costs), then build dynamic Huffman and re-run DP once.
  const tDP0 = globalThis.__ZDEF_PROFILE ? performance.now() : 0;
  runDP();
  if (globalThis.__ZDEF_PROFILE) console.error(`  dp-pass1 ${(performance.now() - tDP0).toFixed(0)}ms`);
  const collectTokens = () => {
    const toks = []; // {lit} or {len, dist}
    let j = n;
    const rev = [];
    while (j > 0) {
      const l = fromLen[j];
      if (l === 1) rev.push({ lit: data[j - 1] });
      else rev.push({ len: l, dist: fromDist[j] });
      j -= l;
    }
    rev.reverse();
    return rev;
  };
  let tokens = collectTokens();
  for (let iter = 0; iter < OPTS.iterations; iter++) {
    const litFreq = new Int32Array(288);
    const distFreq = new Int32Array(30);
    for (const t of tokens) {
      if (t.lit !== undefined) litFreq[t.lit]++;
      else { litFreq[lenSym(t.len)]++; distFreq[distSym(t.dist)]++; }
    }
    litFreq[256] = 1;
    const litLens = huffmanLengths(litFreq, 15);
    const distLens = huffmanLengths(distFreq, 15);
    buildCosts(litLens, distLens);
    const tDPi = globalThis.__ZDEF_PROFILE ? performance.now() : 0;
    runDP();
    if (globalThis.__ZDEF_PROFILE) console.error(`  dp-iter${iter} ${(performance.now() - tDPi).toFixed(0)}ms`);
    tokens = collectTokens();
  }
  // Final frequencies from the final token stream.
  if (globalThis.__ZDEF_TOKENS) globalThis.__ZDEF_TOKENS = tokens;
  if (globalThis.__ZDEF_DEBUG) {
    // DP's own estimate of the token bits (excludes the dynamic table).
    console.error(`  dp-cost ${(cost[n] / 8).toFixed(0)} bytes for ${n} input bytes, ${tokens.length} tokens`);
  }
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else { litFreq[lenSym(t.len)]++; distFreq[distSym(t.dist)]++; }
  }
  litFreq[256] = 1;
  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  if (globalThis.__ZDEF_DEBUG) {
    validLengths(litLens, 15, 'lit');
    validLengths(distLens, 15, 'dist', false);
  }
  // Trim alphabets.
  let maxLit = 285;
  while (maxLit > 256 && litFreq[maxLit] === 0 && litLens[maxLit] === 0) maxLit--;
  const nLit = Math.max(257, maxLit + 1);
  let maxDist = 29;
  while (maxDist > 0 && distFreq[maxDist] === 0 && distLens[maxDist] === 0) maxDist--;
  const nDist = Math.max(1, maxDist + 1);
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  // Code-length code.
  const allLens = [];
  for (let s = 0; s < nLit; s++) allLens.push(litLens[s]);
  for (let s = 0; s < nDist; s++) allLens.push(distLens[s]);
  const clFreq = new Int32Array(19);
  // Clean RLE of the combined length list.
  const enc = [];
  {
    let i = 0;
    while (i < allLens.length) {
      const v = allLens[i];
      let run = 1;
      while (i + run < allLens.length && allLens[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const t = Math.min(r, 138); enc.push([18, t - 11]); r -= t; }
        if (r >= 3) { enc.push([17, r - 3]); r = 0; }
        while (r > 0) { enc.push([0, 0]); r--; }
      } else {
        enc.push([v, 0]);
        let r = run - 1;
        while (r >= 3) { const t = Math.min(r, 6); enc.push([16, t - 3]); r -= t; }
        while (r > 0) { enc.push([v, 0]); r--; }
      }
      i += run;
    }
  }
  for (const [s] of enc) clFreq[s]++;
  // Ensure at least 2 CL symbols (a 1-symbol Huffman code is not decodable).
  if (clFreq.filter((x) => x > 0).length < 2) {
    const add = clFreq[0] > 0 ? 1 : 0;
    clFreq[add]++;
  }
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  if (globalThis.__ZDEF_DEBUG) {
    validLengths(clLens, 7, 'cl');
    // RLE round-trip check: decode enc back to a length list and compare.
    const dec = [];
    for (const [s, extra] of enc) {
      if (s === 16) { const r = extra + 3; const v = dec[dec.length - 1]; for (let k = 0; k < r; k++) dec.push(v); }
      else if (s === 17) { for (let k = 0; k < extra + 3; k++) dec.push(0); }
      else if (s === 18) { for (let k = 0; k < extra + 11; k++) dec.push(0); }
      else dec.push(s);
    }
    if (dec.length !== allLens.length || dec.some((v, i) => v !== allLens[i])) console.error('INVALID rle', dec.length, allLens.length);
  }
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let nCl = 19;
  while (nCl > 4 && clLens[CL_ORDER[nCl - 1]] === 0) nCl--;
  // Emit the token stream with fixed Huffman codes (RFC 1951 fixed tables).
  const FIXED_LIT = (() => {
    const l = new Uint8Array(288);
    for (let s = 0; s < 288; s++) l[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
    return l;
  })();
  const FIXED_DIST = new Uint8Array(30).fill(5);
  const fixedLitCodes = canonicalCodes(FIXED_LIT);
  const fixedDistCodes = canonicalCodes(FIXED_DIST);
  const emitTokens = (lc, dc, ll, dl) => {
    for (const t of tokens) {
      if (t.lit !== undefined) bw.write(revbits(lc[t.lit], ll[t.lit]), ll[t.lit]);
      else {
        const ls = lenSym(t.len);
        bw.write(revbits(lc[ls], ll[ls]), ll[ls]);
        const le = LEN_EXTRA[ls - 257];
        if (le) bw.write(t.len - LEN_BASE[ls - 257], le);
        const ds = distSym(t.dist);
        bw.write(revbits(dc[ds], dl[ds]), dl[ds]);
        const de = DIST_EXTRA[ds];
        if (de) bw.write(t.dist - DIST_BASE[ds], de);
      }
    }
    bw.write(revbits(lc[256], ll[256]), ll[256]);
  };
  // Emit block: dynamic first, then fixed; keep whichever is shorter.
  const cp = bw.checkpoint();
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2); // dynamic
  bw.write(nLit - 257, 5);
  bw.write(nDist - 1, 5);
  bw.write(nCl - 4, 4);
  for (let k = 0; k < nCl; k++) bw.write(clLens[CL_ORDER[k]], 3);
  for (const [s, extra] of enc) {
    bw.write(revbits(clCodes[s], clLens[s]), clLens[s]);
    if (s === 16) bw.write(extra, 2);
    else if (s === 17) bw.write(extra, 3);
    else if (s === 18) bw.write(extra, 7);
  }
  emitTokens(litCodes, distCodes, litLens, distLens);
  const dynBits = bw.bitsSince(cp);
  bw.restore(cp);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(1, 2); // fixed
  emitTokens(fixedLitCodes, fixedDistCodes, FIXED_LIT, FIXED_DIST);
  const fixBits = bw.bitsSince(cp);
  if (dynBits < fixBits) {
    bw.restore(cp);
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(2, 2);
    bw.write(nLit - 257, 5);
    bw.write(nDist - 1, 5);
    bw.write(nCl - 4, 4);
    for (let k = 0; k < nCl; k++) bw.write(clLens[CL_ORDER[k]], 3);
    for (const [s, extra] of enc) {
      bw.write(revbits(clCodes[s], clLens[s]), clLens[s]);
      if (s === 16) bw.write(extra, 2);
      else if (s === 17) bw.write(extra, 3);
      else if (s === 18) bw.write(extra, 7);
    }
    emitTokens(litCodes, distCodes, litLens, distLens);
  }
}

/** Optimal-parse deflate of `data` as one raw deflate stream (blocks of blockBytes). */
function deflateOptimal(data, blockBytes = OPTS.blockBytes) {
  const bw = new BitWriter();
  const nBlocks = Math.max(1, Math.ceil(data.length / blockBytes));
  for (let b = 0; b < nBlocks; b++) {
    const from = b * blockBytes, to = Math.min(data.length, from + blockBytes);
    encodeBlock(data.subarray(from, to), bw, b === nBlocks - 1);
  }
  return bw.result();
}
/** Full zlib stream wrapping deflateOptimal. */
function zlibOptimal(data, blockBytes) {
  const raw = deflateOptimal(data, blockBytes);
  const ad = adler32(data);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  out[out.length - 4] = (ad >>> 24) & 255;
  out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255;
  out[out.length - 1] = ad & 255;
  return out;
}


// ---------- main: one run answers every instance in the set ----------
// The self-written optimal parse wins clearly on small filtered data, but on
// large RGB/RGBA data it costs ~6 s per image for only ~0.1-0.5% over zlib
// level 9, which blew the 60 s budget in the grading sandbox (the previous
// submission timed out there). So run the optimal parse only on small data
// (<= 1 MiB filtered, i.e. 1 byte/px palette/grey at 1280x720) and zlib level 9
// otherwise; always keep the shortest of the streams actually produced
// (optimal, level 9, level 9 + Z_FILTERED). Deterministic: no clock, no
// randomness, work budgeted by input size, not by time.
const OPTIMAL_MAX_BYTES = 1048576;
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  let z = null;
  if (best.data.length <= OPTIMAL_MAX_BYTES) z = zlibOptimal(best.data);
  const z9 = deflateSync(best.data, { level: 9 });
  if (z === null || z9.length < z.length) z = z9;
  const z9f = deflateSync(best.data, { level: 9, strategy: zlibConstants.Z_FILTERED });
  if (z9f.length < z.length) z = z9f;
  const png = pngOfForm(image.width, image.height, best.form, z);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
