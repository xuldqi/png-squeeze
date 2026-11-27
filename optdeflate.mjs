// optdeflate.mjs — a zopfli-style optimal-parse deflate compressor producing a zlib stream.
// Pipeline: hash-chain match finding -> greedy parse for initial symbol statistics -> repeated
// shortest-path (DP) parses under a -log2(freq) cost model -> emit the best token sequence with
// length-limited Huffman codes (package-merge), as one dynamic-Huffman block or one fixed-Huffman
// block, whichever is smaller. Everything is a fixed function of the input bytes.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// symbol index (0-based into the 257..285 range) for a match length
export function lenSym(l) {
  if (l === 258) return 28;
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (LEN_BASE[mid + 1] <= l) lo = mid + 1; else hi = mid; }
  return lo;
}
export function distSym(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (DIST_BASE[mid + 1] <= d) lo = mid + 1; else hi = mid; }
  return lo;
}

/** Adler-32 of a byte array (zlib trailer). */
export function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i]; b += a;
    if ((i & 4095) === 4095) { a %= 65521; b %= 65521; }
  }
  a %= 65521; b %= 65521;
  return ((b << 16) | a) >>> 0;
}

/**
 * Match finding: for every position, the longest match (length >= 3, distance <= 32768) found by
 * walking the hash chain of 3-byte sequences from the nearest candidate (ties keep the nearest).
 * A candidate is counted extension-first: the scan starts at the current best length, since a
 * candidate only matters if it reaches past it, and its prefix is verified only when it does —
 * so the lengths and distances returned are exactly those of a full count, at a fraction of the
 * comparisons in repetitive data.
 * Returns { lenAt, distAt, nearLen, nearDist } (near* mirror the longest match; kept for shape).
 */
export function findMatches(data, maxChain = 1024, niceLen = 258) {
  const n = data.length;
  const lenAt = new Uint16Array(n);
  const distAt = new Uint16Array(n);
  if (n < 4) return { lenAt, distAt, nearLen: lenAt, nearDist: distAt };
  const HSIZE = 1 << 16;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n - 2; i++) {
    const h = (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761 >>> 16) & (HSIZE - 1);
    const maxLen = Math.min(258, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let cand = head[h];
    let tries = maxChain;
    while (cand >= 0 && tries-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      let e = bestLen;
      while (e < maxLen && data[cand + e] === data[i + e]) e++;
      if (e > bestLen) {
        let m = 0;
        while (m < bestLen && data[cand + m] === data[i + m]) m++;
        if (m === bestLen) {
          bestLen = e;
          bestDist = dist;
          if (e >= maxLen || e >= niceLen) break;
        }
      }
      cand = prev[cand];
    }
    if (bestLen >= 3) {
      lenAt[i] = bestLen;
      distAt[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { lenAt, distAt, nearLen: lenAt, nearDist: distAt };
}

/** Symbol frequencies of a greedy tokenisation (longest match wherever one exists). */
export function greedyTokens(data, lenAt, distAt) {
  const n = data.length;
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  let i = 0;
  while (i < n) {
    const L = lenAt[i];
    if (L >= 3) {
      litFreq[257 + lenSym(L)]++;
      distFreq[distSym(distAt[i])]++;
      i += L;
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

/** -log2 probability costs from frequencies; unseen symbols get a punitive but finite cost. */
export function costsFromFreq(freq, total, unseen = 15) {
  const out = new Float64Array(freq.length);
  const lt = Math.log2(total);
  for (let i = 0; i < freq.length; i++) out[i] = freq[i] > 0 ? lt - Math.log2(freq[i]) : unseen;
  return out;
}

// Candidate match lengths the DP tries at a position: all of 3..40, the endpoints of each
// length-code range above that, and 258.
export const CAND = (() => {
  const set = new Set();
  for (let l = 3; l <= 40; l++) set.add(l);
  for (let s = 0; s < 29; s++) {
    set.add(LEN_BASE[s]);
    if (s + 1 < 29) set.add(LEN_BASE[s + 1] - 1);
  }
  set.add(258);
  return [...set].sort((a, b) => a - b);
})();

/**
 * One shortest-path parse under the given costs.
 * Fills pick/pickDist (token length and distance per position; length 0 = literal) and returns
 * the token frequencies of the parse.
 */
export function dpParse(data, M, litCost, distCost, pick, pickDist) {
  const { lenAt, distAt } = M;
  const n = data.length;
  const cost = new Float64Array(n + 1);
  cost[n] = litCost[256];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = lenSym(l);
    lenCost[l] = litCost[257 + s] + LEN_EXTRA[s];
  }
  const distFull = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSym(d);
    distFull[d] = distCost[s] + DIST_EXTRA[s];
  }
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 0;
    const L = lenAt[i];
    if (L >= 3) {
      const base = distFull[distAt[i]];
      for (let ci = 0; ci < CAND.length; ci++) {
        const l = CAND[ci];
        if (l > L) break;
        const c = lenCost[l] + base + cost[i + l];
        if (c < best) { best = c; bl = l; }
      }
    }
    cost[i] = best;
    pick[i] = bl;
    if (bl !== 0) pickDist[i] = distAt[i];
  }
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  let i = 0;
  while (i < n) {
    const l = pick[i];
    if (l === 0) { litFreq[data[i]]++; i++; }
    else {
      litFreq[257 + lenSym(l)]++;
      distFreq[distSym(pickDist[i])]++;
      i += l;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq, estBits: cost[0] };
}

/** Optimal length-limited Huffman code lengths via package-merge. freq: array of counts. */
export function limitedLengths(freq, limit) {
  const syms = [];
  for (let s = 0; s < freq.length; s++) if (freq[s] > 0) syms.push(s);
  const lengths = new Int32Array(freq.length);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const leaves = syms.map((s) => ({ w: freq[s], syms: [s] }));
  const byWeight = (a, b) => a.w - b.w || a.syms[0] - b.syms[0];
  leaves.sort(byWeight);
  let current = leaves;
  for (let level = 1; level < limit; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < current.length; i += 2) {
      packaged.push({ w: current[i].w + current[i + 1].w, syms: current[i].syms.concat(current[i + 1].syms) });
    }
    const merged = [];
    let a = 0, b = 0;
    while (a < packaged.length || b < leaves.length) {
      if (b >= leaves.length || (a < packaged.length && byWeight(packaged[a], leaves[b]) <= 0)) merged.push(packaged[a++]);
      else merged.push(leaves[b++]);
    }
    current = merged;
  }
  const need = 2 * leaves.length - 2;
  for (let i = 0; i < need; i++) for (const s of current[i].syms) lengths[s]++;
  return lengths;
}

/** Canonical codes for a length table: returns { codes: Int32Array, maxLen }. */
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) codes[s] = next[lengths[s]]++;
  return { codes, maxLen };
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  /** A Huffman code: written most-significant bit first. */
  code(codeValue, count) {
    let rev = 0;
    for (let i = 0; i < count; i++) rev = (rev << 1) | ((codeValue >>> i) & 1);
    this.bits(rev, count);
  }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

/** Walk the DP picks and return the token list: [litSymbol] or [lenSymbol, len, dist]. */
export function tokensOf(data, pick, pickDist) {
  const toks = [];
  let i = 0;
  while (i < data.length) {
    const l = pick[i];
    if (l === 0) { toks.push(data[i]); i++; }
    else { toks.push(257 + lenSym(l), l, pickDist[i]); i += l; }
  }
  return toks;
}

function writeTokens(w, toks, litCodes, litLengths, distCodes, distLengths) {
  for (let t = 0; t < toks.length; t++) {
    const s = toks[t];
    w.code(litCodes[s], litLengths[s]);
    if (s > 256) {
      const ls = s - 257;
      const l = toks[++t];
      if (LEN_EXTRA[ls] > 0) w.bits(l - LEN_BASE[ls], LEN_EXTRA[ls]);
      const d = toks[++t];
      const ds = distSym(d);
      w.code(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) w.bits(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.code(litCodes[256], litLengths[256]);
}

/** Emit the token sequence as one fixed-Huffman block (plus zlib wrapper). */
export function emitFixed(data, toks) {
  const litLengths = new Int32Array(288);
  for (let s = 0; s < 288; s++) litLengths[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  const distLengths = new Int32Array(30).fill(5);
  const lit = canonicalCodes(litLengths);
  const dist = canonicalCodes(distLengths);
  const w = new BitWriter();
  w.bits(1, 1); w.bits(1, 2); // BFINAL, BTYPE=fixed
  writeTokens(w, toks, lit.codes, litLengths, dist.codes, distLengths);
  return wrapZlib(w.finish(), data);
}

/** The RLE encoding (over the 19-symbol code-length alphabet) of a length sequence. */
function rleOf(seq) {
  const clSeq = [];
  for (let i = 0; i < seq.length;) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); clSeq.push(18, take - 11, 7); run -= take; }
      if (run >= 3) { clSeq.push(17, run - 3, 3); run = 0; }
      while (run-- > 0) clSeq.push(0);
    } else {
      clSeq.push(v);
      run--;
      while (run >= 3) { const take = Math.min(run, 6); clSeq.push(16, take - 3, 2); run -= take; }
      while (run-- > 0) clSeq.push(v);
    }
  }
  return clSeq;
}

/** Plan a dynamic block for the token frequencies: trimmed lengths, CL encoding, header bit count. */
export function planDynamic(litFreq, distFreq) {
  const litLengths = limitedLengths(litFreq, 15);
  const distLengths = limitedLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) distLengths[0] = 1;
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
  const clSeq = rleOf(seq);
  const clFreq = new Float64Array(19);
  for (let t = 0; t < clSeq.length; t++) {
    const s = clSeq[t];
    clFreq[s]++;
    if (s >= 16) t += 2;
  }
  const clLengths = limitedLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let t = 0; t < clSeq.length; t++) {
    const s = clSeq[t];
    headerBits += clLengths[s];
    if (s >= 16) { headerBits += clSeq[t + 2]; t += 2; }
  }
  return { litLengths, distLengths, clSeq, clLengths, hlit, hdist, hclen, headerBits };
}

/** Exact bit count of the token data under given length tables (excluding header and padding). */
export function tokenBits(toks, litLengths, distLengths) {
  let bits = 0;
  for (let t = 0; t < toks.length; t++) {
    const s = toks[t];
    bits += litLengths[s];
    if (s > 256) {
      const ls = s - 257;
      bits += LEN_EXTRA[ls];
      const d = toks[t + 2];
      const ds = distSym(d);
      bits += distLengths[ds] + DIST_EXTRA[ds];
      t += 2;
    }
  }
  return bits + litLengths[256];
}

/** Emit the token sequence as one dynamic-Huffman block (plus zlib wrapper). */
export function emitDynamic(data, toks, plan) {
  const { litLengths, distLengths, clSeq, clLengths, hlit, hdist, hclen } = plan;
  const lit = canonicalCodes(litLengths);
  const dist = canonicalCodes(distLengths);
  const cl = canonicalCodes(clLengths);
  const w = new BitWriter();
  w.bits(1, 1); w.bits(2, 2); // BFINAL, BTYPE=dynamic
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.bits(clLengths[CL_ORDER[i]], 3);
  for (let t = 0; t < clSeq.length; t++) {
    const s = clSeq[t];
    w.code(cl.codes[s], clLengths[s]);
    if (s >= 16) { w.bits(clSeq[t + 1], clSeq[t + 2]); t += 2; }
  }
  writeTokens(w, toks, lit.codes, litLengths, dist.codes, distLengths);
  return wrapZlib(w.finish(), data);
}

function wrapZlib(deflateBytes, data) {
  const out = new Uint8Array(deflateBytes.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflateBytes, 2);
  const ad = adler32(data);
  const n = out.length;
  out[n - 4] = (ad >>> 24) & 0xff;
  out[n - 3] = (ad >>> 16) & 0xff;
  out[n - 2] = (ad >>> 8) & 0xff;
  out[n - 1] = ad & 0xff;
  return out;
}

export const FIXED_LIT_LENGTHS = (() => {
  const a = new Int32Array(288);
  for (let s = 0; s < 288; s++) a[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return a;
})();
export const FIXED_DIST_LENGTHS = new Int32Array(30).fill(5);

/**
 * The smallest zlib stream this compressor writes for `data`: iterate the optimal parse a fixed
 * number of times, score each parse by its exact emitted bit count (dynamic and fixed tables),
 * and emit the best. Returns a Uint8Array (a complete zlib stream).
 */
export function optDeflate(data, iterations = 5, maxChain = 256, niceLen = 258) {
  const M = findMatches(data, maxChain, niceLen);
  let { litFreq, distFreq } = greedyTokens(data, M.lenAt, M.distAt);
  const pick = new Int32Array(data.length);
  const pickDist = new Uint16Array(data.length);
  let best = null; // { bits, toks, plan|null }
  for (let it = 0; it < iterations; it++) {
    const totalLit = litFreq.reduce((a, b) => a + b, 0);
    const totalDist = Math.max(1, distFreq.reduce((a, b) => a + b, 0));
    const litCost = costsFromFreq(litFreq, totalLit);
    const distCost = costsFromFreq(distFreq, totalDist);
    const r = dpParse(data, M, litCost, distCost, pick, pickDist);
    litFreq = r.litFreq;
    distFreq = r.distFreq;
    const toks = tokensOf(data, pick, pickDist);
    const plan = planDynamic(litFreq, distFreq);
    const dynBits = plan.headerBits + tokenBits(toks, plan.litLengths, plan.distLengths);
    if (best === null || dynBits < best.bits) best = { bits: dynBits, toks, plan };
    const fixBits = 3 + tokenBits(toks, FIXED_LIT_LENGTHS, FIXED_DIST_LENGTHS);
    if (fixBits < best.bits) best = { bits: fixBits, toks, plan: null };
  }
  return best.plan === null ? emitFixed(data, best.toks) : emitDynamic(data, best.toks, best.plan);
}
