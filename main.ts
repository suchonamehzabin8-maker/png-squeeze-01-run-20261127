// png-squeeze-01-run-20261127: a lossless PNG re-encoder that squeezes screenshots
// smaller than the house baseline (fixed-paeth 1.0.0, RGBA + Paeth + zlib 9).
//
// For each instance it reads /input/<id>/image.png (a stored 1280x720 RGBA PNG),
// then writes /output/<id>/image.png holding the same pixels exactly, in as few
// bytes as it can. How it squeezes:
//
//   1. Colour-type reduction. A palette (colour type 3) when the image holds at
//      most 256 colours, grey (type 0) or grey+alpha (type 4) when every pixel
//      is grey, RGB (type 2) when every pixel is opaque, and a tRNS key instead
//      of an alpha channel when the image has a single fully transparent value
//      no opaque pixel uses. Palette entries are tried in count order and in
//      luminance order, transparent entries first so tRNS stays short.
//   2. Filter screening. For every form it tries every fixed filter (0-4),
//      the per-row minimum-sum and fewest-distinct-pairs adaptive choices,
//      and a brute-force choice that weighs each row's five filters by the
//      size of a small zlib stream of that row given the 32 KiB before it,
//      keeping the one whose zlib stream is smallest. Fixed filters win
//      often on screenshots, so they are all tried rather than assumed away.
//   3. Deflate. The winner is written with zlib at level 9, trying the default
//      and the filtered strategy and keeping the smaller stream.
//
// Everything is deterministic: fixed choices, no clock, no randomness, so two
// runs write byte-identical outputs. If anything unexpected happens for an
// instance, it falls back to copying the input file, which is always a valid
// exact answer.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// PNG chunks: CRC-32, chunk assembly, IHDR.
// ---------------------------------------------------------------------------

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

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding: the contest's accepted PNGs (8-bit, non-interlaced, colour
// types 0, 2, 3, 4, 6; chunks IHDR, PLTE, tRNS, IDAT, IEND) to RGBA.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) {
      throw new Error(`unread chunk ${type}`);
    }
    if (header === null && type !== 'IHDR') throw new Error('first chunk is not IHDR');
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('bad colour type');
      if (header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) {
        throw new Error('bad compression, filter or interlace');
      }
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3) throw new Error('bad PLTE');
      if (idat.length > 0) throw new Error('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE size');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) throw new Error('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) throw new Error('bad palette tRNS');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS size');
      } else {
        throw new Error('tRNS with an alpha colour type');
      }
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    }
  }
  if (header === null || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const bpp = CHANNELS[header.colourType];
  const stride = header.width * bpp;
  const total = idat.reduce((s, d) => s + d.length, 0);
  const stream = new Uint8Array(total);
  let at2 = 0;
  for (const d of idat) {
    stream.set(d, at2);
    at2 += d.length;
  }
  const raw = inflateSync(stream);
  if (raw.length !== header.height * (stride + 1)) throw new Error('inflated size mismatch');
  // Unfilter into samples, then expand to RGBA.
  const samples = new Uint8Array(header.height * stride);
  let prev = null;
  for (let y = 0; y < header.height; y++) {
    const rowAt = y * (stride + 1);
    const f = raw[rowAt];
    const cur = raw.subarray(rowAt + 1, rowAt + 1 + stride);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    if (f === 0) {
      out.set(cur);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) out[i] = (cur[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) out[i] = (cur[i] + (prev === null ? 0 : prev[i])) & 0xff;
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? out[i - bpp] : 0;
        const b = prev === null ? 0 : prev[i];
        out[i] = (cur[i] + ((a + b) >> 1)) & 0xff;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? out[i - bpp] : 0;
        const b = prev === null ? 0 : prev[i];
        const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
        out[i] = (cur[i] + paeth(a, b, c)) & 0xff;
      }
    } else {
      throw new Error(`unknown filter ${f}`);
    }
    prev = out;
  }
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  const ct = header.colourType;
  if (ct === 6) {
    rgba.set(samples);
  } else if (ct === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (ct === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (ct === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (ct === 3) {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) throw new Error('palette index past the palette');
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  // Apply a type 0/2 tRNS key: pixels of exactly that value are transparent.
  if (trns !== null && (ct === 0 || ct === 2)) {
    if (ct === 0) {
      const key = (trns[0] << 8) | trns[1];
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d] === (key & 0xff)) rgba[d + 3] = 0;
      }
    } else {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d] === (kr & 0xff) && rgba[d + 1] === (kg & 0xff) && rgba[d + 2] === (kb & 0xff)) {
          rgba[d + 3] = 0;
        }
      }
    }
  }
  return { width: header.width, height: header.height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: opacity, greyness, colour census, transparent key.
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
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
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries in the order a trial writes them: transparent entries
// first (by alpha), then by `order` ('count' or 'luminance').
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
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The forms an image can be written in: palette forms when it holds at most
// 256 colours, then the channel form (grey/RGB, with or without alpha).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: the five PNG filters, minimum-sum and fewest-pairs choices.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples`, each row behind its filter byte,
// by `choice`: a fixed filter type (0-4) for every row, 'minsum', 'pairs'
// or 'brute'. 'brute' weighs each row's five filters by the size of a
// level-4 zlib stream of that row given the 32 KiB written before it, and
// keeps the smallest: it costs five small zlib runs a row, but it finds
// filter choices the heuristics miss (notably on grey images).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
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
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Encoding one image: screen every form and filter choice, keep the smallest
// file. Screening weighs with zlib at level 6; the winner is rewritten at
// level 9 with the default and the filtered strategy, keeping the smaller.
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FILTER_CHOICES = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
const FIXED_CHUNKS = 8 + 25 + 12 + 12; // signature + IHDR + IDAT + IEND

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function encodeImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    let formBest = null;
    for (const choice of FILTER_CHOICES) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const screened = deflateSync(data, SCREEN);
      const bytes = screened.length + chunks + FIXED_CHUNKS;
      if (formBest === null || bytes < formBest.bytes) {
        formBest = { data, bytes };
      }
    }
    // Rewrite the form's winner at level 9, both strategies, keep smaller.
    let zlibBest = null;
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(formBest.data, { level: 9, memLevel: 9, strategy });
      if (zlibBest === null || z.length < zlibBest.length) zlibBest = z;
    }
    const bytes = zlibBest.length + chunks + FIXED_CHUNKS;
    if (best === null || bytes < best.bytes) {
      best = { form, zlib: zlibBest, bytes };
    }
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

// ---------------------------------------------------------------------------
// Main: every instance in /input, one answer in /output/<id>/image.png.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  let input;
  try {
    input = readFileSync(inPath);
  } catch {
    continue;
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  const outPath = join(OUTPUT_DIR, id, 'image.png');
  try {
    const image = decodePng(new Uint8Array(input));
    writeFileSync(outPath, encodeImage(image.rgba, image.width, image.height));
  } catch {
    // Any surprise: the input file itself is always a valid exact answer.
    writeFileSync(outPath, input);
  }
}
