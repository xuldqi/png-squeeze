// squeeze.mjs — the lossless PNG recompressor at the heart of this entry.
//
// For each screenshot it screens every pixel-exact way of writing the image that the contest's decoder
// accepts, then keeps the smallest file:
//   - colour forms: a palette (colour type 3, PLTE + a short tRNS) when the image holds at most 256
//     colours, in two palette orders (by count, by luminance); grey (0) or
//     grey+alpha (4) when every pixel is grey; RGB (2) when opaque; a tRNS key colour instead of an
//     alpha channel when exactly one fully transparent value appears and no opaque pixel uses it;
//     RGBA (6) otherwise.
//   - filterings of each form: every row one fixed filter (none or up), or each row its own, chosen
//     per row by the fewest distinct neighbouring byte pairs.
// The screen weighs each candidate by deflating it once at zlib level 6; the three lightest candidates
// are then re-deflated at level 9 under several strategies and the smallest stream wins. The lightest
// candidate's data also goes through an optimal-parse deflater (optdeflate.mjs: hash-chain match
// search, shortest-path parse under a frequency cost model, length-limited Huffman codes), with the
// search depth tiered by the data size and a sampled probe gating the largest inputs; its stream is
// verified by inflating it back before it may win. Every choice is a fixed function of the pixels —
// no clock, no randomness — so two runs write identical bytes.

import { constants, deflateSync, inflateSync } from 'node:zlib';
import { filterRow, ihdrOf, pngOf, signedSum } from './png.mjs';
import { optDeflate } from './optdeflate.mjs';

const SCREEN_OPTS = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL_OPTS = Object.freeze([
  Object.freeze({ level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }),
  Object.freeze({ level: 9, memLevel: 8, strategy: constants.Z_FILTERED }),
]);
const RLE_OPTS = Object.freeze({ level: 9, memLevel: 8, strategy: constants.Z_RLE });

/** What an image holds: opacity, greyness, and its colours with counts when there are at most 256. */
export function analyse(rgba) {
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let d = 0; d < rgba.length; d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const seen = counts.get(key);
      if (seen === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, { rgba: [r, g, b, a], count: 1 });
      } else seen.count++;
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

/**
 * The single fully transparent value an image may carry by tRNS key instead of an alpha channel:
 * every non-opaque pixel is exactly this value at alpha 0, and no opaque pixel uses the value.
 * Returns the grey level or the packed RGB, or null when there is no such key.
 */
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

/** The image's samples in colour type ct (0, 2, 4 or 6) taken from its RGBA pixels. */
function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array((rgba.length >>> 2) * ch);
  for (let d = 0, s = 0; d < rgba.length; d += 4, s += ch) {
    out[s] = rgba[d];
    if (ch >= 2) out[s + 1] = ct === 4 ? rgba[d + 3] : rgba[d + 1];
    if (ch === 3) out[s + 2] = rgba[d + 2];
  }
  return out;
}

/**
 * A palette form { plte, trns, indices } for an image of at most 256 colours. Entries with alpha below
 * 255 come first (by alpha) so the tRNS chunk stays short; the rest follow `order`.
 */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const pack = (c) => (c.rgba[0] << 24) | (c.rgba[1] << 16) | (c.rgba[2] << 8) | c.rgba[3];
  const entries = colours.map((c, i) => ({ ...c, first: i }));
  entries.sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (tx === 0) return x.first - y.first;
    if (order === 'luminance') return lum(x) - lum(y) || x.first - y.first;
    if (order === 'occurrence') return x.first - y.first;
    return y.count - x.count || x.first - y.first; // 'count'
  });
  const index = new Map(entries.map((c, i) => [pack(c), i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const indices = new Uint8Array(rgba.length >>> 2);
  for (let i = 0, d = 0; i < indices.length; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { plte, trns, indices };
}

/** The cost of a filtered row under the fewest-distinct-pairs heuristic. */
function pairsCost(row, seen, stamp) {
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

/** The cost of a filtered row under its byte entropy (bits, summed over the row). */
function entropyCost(row, counts) {
  counts.fill(0);
  for (let i = 0; i < row.length; i++) counts[row[i]]++;
  let bits = 0;
  for (let b = 0; b < 256; b++) {
    const c = counts[b];
    if (c !== 0) bits += c * Math.log2(row.length / c);
  }
  return bits;
}

/**
 * The filtered bytes of an image of `samples` (height rows of width*bpp), each row behind its filter
 * byte. `choice` is one filter type for every row, or 'minsum', 'pairs' or 'entropy' to pick per row
 * (the lower filter type wins a tie).
 */
export function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(choice, samples.subarray(y * stride, (y + 1) * stride), y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  const counts = new Int32Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = choice === 'minsum' ? signedSum(trials[t]) : choice === 'pairs' ? pairsCost(trials[t], seen, ++stamp) : entropyCost(trials[t], counts);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

/** The candidate forms of an image: { colourType, bpp, samples, plte, trns, filters }. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: [0, 'pairs'] });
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
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 2, 'pairs'] });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file (12 bytes of framing around each). */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The PNG of an image written in `form` whose IDAT holds the single zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/**
 * The optimal-parse deflater's stream for a finalist's filtered data, or null when it should not
 * be used: the search runs deepest on the smallest data; mid-size data is skipped (its gains per
 * second were the worst of the set); the largest data is gated by a sampled probe — a slice from
 * the middle of the data (the first rows of a screenshot are often flat and say little about the
 * rest) must compress clearly better than zlib before the full run is earned. The stream is only
 * returned once inflating it reproduces the data byte for byte; any failure falls back to zlib.
 */
function optStream(data) {
  let stream = null;
  try {
    if (data.length <= 1100000) {
      stream = optDeflate(data, 3, 1024, 258);
    } else if (data.length > 3000000) {
      const mid = data.length >> 1;
      const sample = data.subarray(mid, mid + 393216);
      const probe = optDeflate(sample, 2, 512, 48);
      const probeZlib = deflateSync(sample, FINAL_OPTS[0]);
      if (probe.length < probeZlib.length * 0.99) stream = optDeflate(data, 2, 512, 48);
    }
  } catch {
    stream = null;
  }
  if (stream === null) return null;
  try {
    const back = inflateSync(stream);
    if (back.length !== data.length) return null;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return null;
  } catch {
    return null;
  }
  return stream;
}

/**
 * The smallest lossless PNG of the image this entry can write: screen every form and filtering at
 * level 6, re-deflate the three lightest at level 9 under several strategies, and also try the
 * optimal-parse deflater on the lightest candidate; keep the smallest file.
 */
export function squeezePng(rgba, width, height) {
  const finalists = [];
  for (const form of formsOf(rgba)) {
    const overhead = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      const weight = stream.length + overhead;
      finalists.push({ form, data, stream: new Uint8Array(stream), weight });
      finalists.sort((a, b) => a.weight - b.weight);
      if (finalists.length > 3) finalists.length = 3;
    }
  }
  let best = null;
  for (const cand of finalists) {
    if (best === null || cand.weight < best.weight) best = { form: cand.form, stream: cand.stream, weight: cand.weight };
  }
  const top = finalists[0];
  const opt = optStream(top.data);
  let optWon = false;
  if (opt !== null) {
    const weight = opt.length + chunkBytes(top.form);
    if (weight < best.weight) {
      best = { form: top.form, stream: opt, weight };
      optWon = weight < top.weight * 0.995;
    }
  }
  // The level-9 passes only run when the optimal-parse stream did not win decisively: they have
  // never beaten it by then, and skipping them keeps the whole set well inside the time wall.
  if (!optWon) {
    for (const cand of finalists) {
      const overhead = chunkBytes(cand.form);
      const tries = cand.form.colourType === 3 ? [...FINAL_OPTS, RLE_OPTS] : FINAL_OPTS;
      for (const opts of tries) {
        const stream = deflateSync(cand.data, opts);
        const weight = stream.length + overhead;
        if (weight < best.weight) best = { form: cand.form, stream: new Uint8Array(stream), weight };
      }
    }
  }
  return pngOfForm(width, height, best.form, best.stream);
}
