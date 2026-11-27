// An optimal-parsing DEFLATE, in the manner of zopfli: the match finder offers every length it can reach at each
// position, a shortest-path parse picks the cheapest sequence of literals and matches under a Huffman cost model, and
// the model is rebuilt from that parse and the parse run again, so cost and choice converge.
//
// zlib's own level 9 takes the longest match it finds, with one step of lazy evaluation. That is a greedy parse: a
// long match here can cost more than two shorter ones if the shorter ones use cheaper symbols. Searching the parse
// against the real symbol costs is what the public tools (zopfli, ECT, oxipng -Z) do, and it is worth a few per cent
// of the stream, which is the difference this entry is after.
//
// Everything here is integer and deterministic: no clock, no randomness, no floating-point comparison that could
// settle differently on another machine. Costs are kept in whole bits.

const LEN_BASE = Uint16Array.of(3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258);
const LEN_EXTRA = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0);
const DIST_BASE = Uint16Array.of(1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577);
const DIST_EXTRA = Uint8Array.of(0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13);
/** The order code lengths are written in a dynamic block's header. */
const CL_ORDER = Uint8Array.of(16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15);

const WINDOW = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

/** length 3..258 -> its length code index 0..28. */
const LEN_CODE = (() => {
  const t = new Uint8Array(MAX_MATCH + 1);
  for (let c = 0, len = MIN_MATCH; len <= MAX_MATCH; len++) {
    while (c < 28 && len >= LEN_BASE[c + 1]) c++;
    t[len] = c;
  }
  return t;
})();

/** distance 1..32768 -> its distance code 0..29. */
function distCode(d) {
  let c = 0;
  while (c < 29 && d >= DIST_BASE[c + 1]) c++;
  return c;
}

/**
 * Canonical Huffman code lengths for `freqs`, none longer than `limit`. Frequencies are halved and the tree rebuilt
 * until it fits, which costs a little ratio and keeps the code legal; DEFLATE allows 15 bits for the literal and
 * distance alphabets and 7 for the code-length alphabet.
 */
function codeLengths(freqs, limit) {
  const n = freqs.length;
  const work = Int32Array.from(freqs);
  const lengths = new Uint8Array(n);
  for (;;) {
    let used = 0;
    for (let i = 0; i < n; i++) if (work[i] > 0) used++;
    lengths.fill(0);
    if (used === 0) return lengths;
    if (used === 1) {
      for (let i = 0; i < n; i++) if (work[i] > 0) lengths[i] = 1;
      return lengths;
    }
    // A simple Huffman build: nodes in a list, repeatedly merge the two lightest.
    const weight = [];
    const leaves = [];
    for (let i = 0; i < n; i++) {
      if (work[i] > 0) {
        weight.push(work[i]);
        leaves.push([i]);
      }
    }
    const depth = new Int32Array(n);
    while (weight.length > 1) {
      let a = 0;
      let b = -1;
      for (let i = 1; i < weight.length; i++) if (weight[i] < weight[a]) a = i;
      for (let i = 0; i < weight.length; i++) if (i !== a && (b < 0 || weight[i] < weight[b])) b = i;
      for (const s of leaves[a]) depth[s]++;
      for (const s of leaves[b]) depth[s]++;
      weight[a] += weight[b];
      leaves[a] = leaves[a].concat(leaves[b]);
      weight.splice(b, 1);
      leaves.splice(b, 1);
    }
    let over = 0;
    for (let i = 0; i < n; i++) {
      lengths[i] = depth[i];
      if (depth[i] > over) over = depth[i];
    }
    if (over <= limit) return lengths;
    for (let i = 0; i < n; i++) if (work[i] > 0) work[i] = (work[i] + 1) >> 1;
  }
}

/** Canonical codes for the given lengths (DEFLATE's rule: shorter codes first, then by symbol). */
function canonical(lengths) {
  let max = 0;
  for (const l of lengths) if (l > max) max = l;
  const count = new Int32Array(max + 1);
  for (const l of lengths) if (l > 0) count[l]++;
  const next = new Int32Array(max + 2);
  let code = 0;
  for (let bits = 1; bits <= max; bits++) {
    code = (code + count[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = next[lengths[i]]++;
  return codes;
}

/** A bit sink that writes DEFLATE's little-endian bit order. */
class Bits {
  constructor() {
    this.bytes = new Uint8Array(1 << 16);
    this.at = 0;
    this.bit = 0;
    this.acc = 0;
  }
  room(extra) {
    if (this.at + extra + 8 <= this.bytes.length) return;
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.at + extra + 64));
    grown.set(this.bytes.subarray(0, this.at));
    this.bytes = grown;
  }
  push(value, count) {
    this.room((count >> 3) + 2);
    this.acc |= value << this.bit;
    this.bit += count;
    while (this.bit >= 8) {
      this.bytes[this.at++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.bit -= 8;
    }
  }
  /** A Huffman code is written most significant bit first. */
  pushCode(code, count) {
    let reversed = 0;
    for (let i = 0; i < count; i++) reversed |= ((code >>> (count - 1 - i)) & 1) << i;
    this.push(reversed, count);
  }
  finish() {
    if (this.bit > 0) {
      this.room(2);
      this.bytes[this.at++] = this.acc & 0xff;
      this.bit = 0;
      this.acc = 0;
    }
    return this.bytes.subarray(0, this.at);
  }
}

/** Adler-32, zlib's check value. */
function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * The match finder: hash chains over three-byte keys. `sublen[len]` is left holding the smallest distance that
 * reaches `len` bytes at the position asked about, for every length the position can reach.
 */
class Matcher {
  constructor(data, chain) {
    this.data = data;
    this.chain = chain;
    this.head = new Int32Array(1 << 15).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
  }
  hash(i) {
    const d = this.data;
    return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff;
  }
  insert(i) {
    if (i + MIN_MATCH > this.data.length) return;
    const h = this.hash(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  /** The longest match at `i`, filling `sublen`; returns that length (0 when there is none). */
  find(i, sublen) {
    const d = this.data;
    const n = d.length;
    const limit = Math.min(MAX_MATCH, n - i);
    if (limit < MIN_MATCH) return 0;
    let best = 0;
    let tries = this.chain;
    const floor = i > WINDOW ? i - WINDOW : 0;
    // The chain starts at the newest earlier position sharing this hash, which lives in the hash table.
    for (let p = this.head[this.hash(i)]; p >= floor && tries-- > 0; p = this.prev[p]) {
      let l = 0;
      while (l < limit && d[p + l] === d[i + l]) l++;
      if (l >= MIN_MATCH && l > best) {
        const dist = i - p;
        for (let k = best + 1; k <= l; k++) sublen[k] = dist;
        best = l;
        if (best === limit) break;
      }
    }
    return best;
  }
}

/** The cost in whole bits of a literal, under a model. */
const litCost = (model, byte) => model.lit[byte];
/** The cost in whole bits of a match of `len` at `dist`. */
function matchCost(model, len, dist) {
  const lc = LEN_CODE[len];
  const dc = distCode(dist);
  return model.lit[257 + lc] + LEN_EXTRA[lc] + model.dist[dc] + DIST_EXTRA[dc];
}

/** A starting cost model: rough static costs, enough for the first parse. */
function firstModel() {
  const lit = new Uint16Array(288).fill(9);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  const dist = new Uint16Array(30).fill(5);
  return { lit, dist };
}

/** The model implied by a parse's symbol frequencies. An unused symbol is priced high so the parse avoids it. */
function modelOf(litFreq, distFreq) {
  const ll = codeLengths(litFreq, 15);
  const dl = codeLengths(distFreq, 15);
  const lit = new Uint16Array(288);
  const dist = new Uint16Array(30);
  for (let i = 0; i < 288; i++) lit[i] = ll[i] > 0 ? ll[i] : 15;
  for (let i = 0; i < 30; i++) dist[i] = dl[i] > 0 ? dl[i] : 15;
  return { lit, dist };
}

/**
 * The cheapest parse of `data` under `model`, by shortest path. Only a few candidate lengths are weighed at each
 * position - the longest match, a short step down from it, and the shortest match - which keeps the search near
 * linear while still letting a cheap pair of matches beat one expensive long one.
 */
const UNREACHED = 0x7fffffff;

function parse(data, matcher, model) {
  const n = data.length;
  const cost = new Int32Array(n + 1).fill(UNREACHED);
  const from = new Int32Array(n + 1).fill(-1);
  const useLen = new Uint16Array(n + 1);
  const useDist = new Uint16Array(n + 1);
  cost[0] = 0;
  const sublen = new Uint16Array(MAX_MATCH + 1);
  const candidates = new Int32Array(5);
  for (let i = 0; i < n; i++) {
    const here = cost[i];
    if (here === UNREACHED) continue;
    // A literal is always available.
    const lc = here + litCost(model, data[i]);
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      from[i + 1] = i;
      useLen[i + 1] = 0;
    }
    const best = matcher.find(i, sublen);
    matcher.insert(i);
    if (best >= MIN_MATCH) {
      candidates[0] = best;
      candidates[1] = best - 1;
      candidates[2] = best - 2;
      candidates[3] = MIN_MATCH;
      candidates[4] = MIN_MATCH + 1;
      for (let k = 0; k < 5; k++) {
        const len = candidates[k];
        if (len < MIN_MATCH || len > best) continue;
        const dist = sublen[len];
        if (dist === 0) continue;
        const c = here + matchCost(model, len, dist);
        if (c < cost[i + len]) {
          cost[i + len] = c;
          from[i + len] = i;
          useLen[i + len] = len;
          useDist[i + len] = dist;
        }
      }
      // find() only writes the lengths it reached; clear them for the next position.
      sublen.fill(0, 0, best + 1);
    }
  }
  // Walk the path back, then reverse it into forward order, in typed arrays.
  let count = 0;
  for (let i = n; i > 0; i = from[i]) count++;
  const sLen = new Uint16Array(count);
  const sDist = new Uint16Array(count);
  const sLit = new Uint8Array(count);
  let w = count;
  for (let i = n; i > 0; ) {
    const p = from[i];
    w--;
    if (useLen[i] === 0) {
      sLen[w] = 0;
      sLit[w] = data[p];
    } else {
      sLen[w] = useLen[i];
      sDist[w] = useDist[i];
    }
    i = p;
  }
  return { sLen, sDist, sLit, count };
}

/** The symbol frequencies of a parse, with the end-of-block symbol counted. */
function frequencies(steps) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let k = 0; k < steps.count; k++) {
    const len = steps.sLen[k];
    if (len === 0) litFreq[steps.sLit[k]]++;
    else {
      litFreq[257 + LEN_CODE[len]]++;
      distFreq[distCode(steps.sDist[k])]++;
    }
  }
  litFreq[256]++;
  // A block with no match still needs one legal distance code for the decoder's table.
  let anyDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) anyDist = true;
  if (!anyDist) distFreq[0] = 1;
  return { litFreq, distFreq };
}

/** Write a dynamic-Huffman block holding `steps`, as the final block. */
function writeBlock(bits, steps, litFreq, distFreq) {
  const llLengths = codeLengths(litFreq, 15);
  const dLengths = codeLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && llLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dLengths[hdist - 1] === 0) hdist--;

  // The code lengths of both trees, run-length encoded with symbols 16, 17 and 18.
  const flat = new Uint8Array(hlit + hdist);
  flat.set(llLengths.subarray(0, hlit), 0);
  flat.set(dLengths.subarray(0, hdist), hlit);
  const items = [];
  const clFreq = new Int32Array(19);
  for (let i = 0; i < flat.length; ) {
    const v = flat[i];
    let run = 1;
    while (i + run < flat.length && flat[i + run] === v) run++;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        items.push([18, take - 11, 7]);
        clFreq[18]++;
        run -= take;
        i += take;
      }
      while (run >= 3) {
        const take = Math.min(run, 10);
        items.push([17, take - 3, 3]);
        clFreq[17]++;
        run -= take;
        i += take;
      }
      for (let k = 0; k < run; k++) {
        items.push([0, 0, 0]);
        clFreq[0]++;
      }
      i += run;
    } else {
      items.push([v, 0, 0]);
      clFreq[v]++;
      i++;
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        items.push([16, take - 3, 2]);
        clFreq[16]++;
        run -= take;
        i += take;
      }
      for (let k = 0; k < run; k++) {
        items.push([v, 0, 0]);
        clFreq[v]++;
      }
      i += run;
    }
  }
  const clLengths = codeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;

  bits.push(1, 1); // final block
  bits.push(2, 2); // dynamic Huffman
  bits.push(hlit - 257, 5);
  bits.push(hdist - 1, 5);
  bits.push(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bits.push(clLengths[CL_ORDER[i]], 3);
  const clCodes = canonical(clLengths);
  for (const [sym, extra, extraBits] of items) {
    bits.pushCode(clCodes[sym], clLengths[sym]);
    if (extraBits > 0) bits.push(extra, extraBits);
  }
  const llCodes = canonical(llLengths);
  const dCodes = canonical(dLengths);
  for (let k = 0; k < steps.count; k++) {
    const len = steps.sLen[k];
    if (len === 0) {
      const sym = steps.sLit[k];
      bits.pushCode(llCodes[sym], llLengths[sym]);
    } else {
      const lc = LEN_CODE[len];
      bits.pushCode(llCodes[257 + lc], llLengths[257 + lc]);
      if (LEN_EXTRA[lc] > 0) bits.push(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dist = steps.sDist[k];
      const dc = distCode(dist);
      bits.pushCode(dCodes[dc], dLengths[dc]);
      if (DIST_EXTRA[dc] > 0) bits.push(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bits.pushCode(llCodes[256], llLengths[256]);
}

/**
 * A zlib stream of `data`, parsed against a cost model refined `iterations` times. `chain` bounds the match finder's
 * hash chain, which is what the run's cost scales with.
 */
export function optimalZlib(data, { iterations = 3, chain = 32 } = {}) {
  let model = firstModel();
  let best = null;
  for (let round = 0; round < iterations; round++) {
    const matcher = new Matcher(data, chain);
    const steps = parse(data, matcher, model);
    const { litFreq, distFreq } = frequencies(steps);
    const bits = new Bits();
    bits.push(0x78, 8);
    bits.push(0x01, 8);
    writeBlock(bits, steps, litFreq, distFreq);
    const body = bits.finish();
    const out = new Uint8Array(body.length + 4);
    out.set(body, 0);
    const sum = adler32(data);
    out[body.length] = (sum >>> 24) & 0xff;
    out[body.length + 1] = (sum >>> 16) & 0xff;
    out[body.length + 2] = (sum >>> 8) & 0xff;
    out[body.length + 3] = sum & 0xff;
    if (best === null || out.length < best.length) best = out;
    model = modelOf(litFreq, distFreq);
  }
  return best;
}
