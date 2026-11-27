// png.mjs — a small PNG reader/writer written for this entry (no dependencies beyond node:zlib).
//
// decodePng reads the PNG subset this contest uses: bit depth 8, non-interlaced, colour types 0 (grey),
// 2 (RGB), 3 (palette), 4 (grey+alpha) and 6 (RGBA), and returns every pixel as RGBA bytes — a fully
// transparent pixel keeps its colour channels, exactly as the checker compares them.
// pngOf assembles a PNG from [type, data] chunk pairs with correct CRCs; the caller picks the chunks, so
// an answer can hold exactly IHDR, PLTE, tRNS, IDAT and IEND and nothing else.

import { inflateSync } from 'node:zlib';

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

// CRC-32 (PNG polynomial 0xedb88320), table built once.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const u32be = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

/** The Paeth predictor of the PNG specification. */
export function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? above : upLeft;
}

/**
 * Filter one row of samples into `out` (no filter byte; the caller writes it). `cur` and `prev` are the
 * unfiltered rows (prev null on the first row); bpp is bytes per pixel of the form being written.
 */
export function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const above = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = cur[i] - left;
    else if (type === 2) v = cur[i] - above;
    else if (type === 3) v = cur[i] - ((left + above) >> 1);
    else v = cur[i] - paeth(left, above, upLeft);
    out[i] = v & 0xff;
  }
}

/** Undo one row's filter in place: row holds the filtered bytes, prev the reconstructed row above. */
function unfilterRow(type, row, prev, bpp) {
  const n = row.length;
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const above = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let add;
    if (type === 0) add = 0;
    else if (type === 1) add = left;
    else if (type === 2) add = above;
    else if (type === 3) add = (left + above) >> 1;
    else if (type === 4) add = paeth(left, above, upLeft);
    else throw new Error(`filter type ${type}`);
    row[i] = (row[i] + add) & 0xff;
  }
}

/** The sum of a filtered row's bytes read as signed values — the PNG spec's minimum-sum filter heuristic. */
export function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += Math.abs(row[i] < 128 ? row[i] : row[i] - 256);
  return s;
}

/** The 13-byte IHDR data for a non-interlaced 8-bit image of the given colour type. */
export function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d; // compression 0, filter 0, interlace 0
}

/** Assemble a PNG from [type, data] pairs, each chunk length-prefixed and CRC'd. */
export function pngOf(chunks) {
  let total = SIGNATURE.length;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  const dv = new DataView(out.buffer);
  for (const [type, data] of chunks) {
    dv.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    dv.setUint32(at + 8 + data.length, crc32(out.subarray(at + 4, at + 8 + data.length)));
    at += 12 + data.length;
  }
  return out;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decode a PNG to { ok, width, height, rgba } (rgba = width*height*4 bytes), or { ok: false, why }.
 * Only the contest's subset is accepted: 8-bit, non-interlaced, colour types 0/2/3/4/6.
 */
export function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (bytes.length < 8 || !SIGNATURE.every((v, i) => bytes[i] === v)) return fail('not a PNG');
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte = null;
  let trns = null;
  const idat = [];
  let idatLen = 0;
  let at = 8;
  let sawIend = false;
  while (at + 12 <= bytes.length) {
    const len = u32be(bytes, at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (data.length !== len) return fail('truncated chunk');
    if (crc32(bytes.subarray(at + 4, at + 8 + len)) !== u32be(bytes, at + 8 + len)) return fail(`bad CRC in ${type}`);
    if (type === 'IHDR') {
      width = u32be(data, 0);
      height = u32be(data, 4);
      if (data[8] !== 8) return fail('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) return fail(`colour type ${colourType}`);
      if (data[12] !== 0) return fail('interlaced');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    at += 12 + len;
  }
  if (!sawIend || colourType < 0) return fail('no IHDR or IEND');
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  let raw;
  try {
    raw = inflateSync(joined);
  } catch {
    return fail('IDAT does not inflate');
  }
  if (raw.length < height * (stride + 1)) return fail('inflated data too short');
  // Unfilter into per-type samples first, then expand to RGBA.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const row = samples.subarray(y * stride, (y + 1) * stride);
    row.set(raw.subarray(rowAt + 1, rowAt + 1 + stride));
    unfilterRow(raw[rowAt], row, y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), ch);
  }
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
    return { ok: true, width, height, rgba };
  }
  const trnsGrey = trns && colourType === 0 ? (trns[0] << 8) | trns[1] : -1;
  const trnsRgb = trns && colourType === 2 ? [((trns[0] << 8) | trns[1]), ((trns[2] << 8) | trns[3]), ((trns[4] << 8) | trns[5])] : null;
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += ch, d += 4) {
    if (colourType === 0) {
      const g = samples[s];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === trnsGrey ? 0 : 255;
    } else if (colourType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    } else if (colourType === 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = trnsRgb && samples[s] === trnsRgb[0] && samples[s + 1] === trnsRgb[1] && samples[s + 2] === trnsRgb[2] ? 0 : 255;
    } else {
      // palette
      const idx = samples[s];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}
