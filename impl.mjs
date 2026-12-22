import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Calling-code table: [code, trunk?, allowed national lengths...]
const C = [
  [1, 0, 10], [20, 1, 8, 9, 10], [27, 1, 9], [30, 0, 10], [31, 1, 9],
  [32, 1, 8, 9], [33, 1, 9], [34, 0, 9], [39, 0, 6, 7, 8, 9, 10, 11],
  [40, 1, 9], [41, 1, 9], [44, 1, 9, 10], [45, 0, 8], [46, 1, 7, 8, 9],
  [47, 0, 8], [48, 0, 9], [49, 1, 6, 7, 8, 9, 10, 11], [51, 1, 8, 9],
  [52, 0, 10], [55, 1, 10, 11], [56, 0, 9], [60, 1, 8, 9, 10], [61, 1, 9],
  [64, 1, 8, 9, 10], [65, 0, 8], [66, 1, 8, 9], [81, 1, 9, 10],
  [82, 1, 8, 9, 10], [84, 1, 9, 10], [86, 1, 10, 11], [90, 1, 10],
  [91, 1, 10], [92, 1, 9, 10], [94, 1, 9], [212, 1, 9], [234, 1, 8, 10],
  [254, 1, 9], [351, 0, 9], [353, 1, 7, 8, 9], [380, 1, 9], [420, 0, 9],
  [852, 0, 8], [886, 1, 8, 9], [966, 1, 9], [971, 1, 8, 9], [972, 1, 8, 9],
];
const trunk = new Uint8Array(1000); // 1 where the code has trunk prefix 0
const lens = new Int32Array(1000); // bitmask of allowed national lengths, 0 = not in table
for (let i = 0; i < C.length; i++) {
  const row = C[i];
  trunk[row[0]] = row[1];
  let m = 0;
  for (let j = 2; j < row.length; j++) m |= 1 << row[j];
  lens[row[0]] = m;
}

const dg = new Uint8Array(64); // scratch: digits of the current line (a line holds at most 64 chars)

// Normalizes buf[start..end) (CR already stripped by caller) into out at cursor o.
// Returns the new cursor, or -1 when the line is INVALID.
function normalize(buf, start, end, out, o) {
  // Step 1: extension. Find the first letter or '#'.
  let cut = end;
  for (let i = start; i < end; i++) {
    const c = buf[i];
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 35) { cut = i; break; }
  }
  if (cut < end) {
    let p = cut;
    const c0 = buf[p] | 32;
    if (buf[p] === 35) {
      p++;
    } else if (c0 === 120) { // x
      p++;
    } else if (c0 === 101) { // e: ext / ext. / extension
      if (end - p >= 9 &&
        (buf[p + 1] | 32) === 120 && (buf[p + 2] | 32) === 116 &&
        (buf[p + 3] | 32) === 101 && (buf[p + 4] | 32) === 110 &&
        (buf[p + 5] | 32) === 115 && (buf[p + 6] | 32) === 105 &&
        (buf[p + 7] | 32) === 111 && (buf[p + 8] | 32) === 110) {
        p += 9; // extension
      } else if (end - p >= 3 && (buf[p + 1] | 32) === 120 && (buf[p + 2] | 32) === 116) {
        p += 3; // ext
        if (p < end && buf[p] === 46) p++; // ext.
      } else {
        return -1;
      }
    } else {
      return -1;
    }
    while (p < end && (buf[p] === 32 || buf[p] === 9)) p++;
    let n = 0;
    while (p < end && buf[p] >= 48 && buf[p] <= 57) { p++; n++; }
    if (n < 1 || n > 6) return -1;
    while (p < end && (buf[p] === 32 || buf[p] === 9)) p++;
    if (p !== end) return -1;
  }

  // Step 2: characters. Digits into dg; one leading +; noise skipped.
  let n = 0, plus = 0;
  for (let i = start; i < cut; i++) {
    const c = buf[i];
    if (c >= 48 && c <= 57) {
      dg[n++] = c - 48;
    } else if (c === 43) {
      if (plus || n !== 0) return -1;
      plus = 1;
    } else if (c === 32 || c === 9 || c === 45 || c === 46 || c === 47 || c === 40 || c === 41) {
      // noise: space, tab, hyphen, dot, slash, brackets
    } else {
      return -1;
    }
  }
  if (n === 0) return -1;

  // Step 3: international prefix.
  let off = 0;
  if (!plus) {
    if (n >= 2 && dg[0] === 0 && dg[1] === 0) {
      off = 2; // 00
    } else if (n >= 3 && dg[0] === 0 && dg[1] === 1 && dg[2] === 1) {
      off = 3; // 011
    } else if (dg[0] === 0) {
      return -1; // trunk 0 with no country
    } else if (n === 10 && dg[0] >= 2) {
      // North American national number.
      out[o++] = 43; out[o++] = 49;
      for (let i = 0; i < 10; i++) out[o++] = 48 + dg[i];
      out[o++] = 10;
      return o;
    }
  }
  if (off >= n || dg[off] === 0) return -1;

  // Step 4: calling code (no code is a prefix of another).
  let code = 0, clen = 0;
  for (let l = 1; l <= 3 && off + l <= n; l++) {
    let v = 0;
    for (let j = 0; j < l; j++) v = v * 10 + dg[off + j];
    if (lens[v]) { code = v; clen = l; break; }
  }
  if (!clen) return -1;

  // Step 5: trunk prefix.
  let ns = off + clen, nn = n - ns;
  if (trunk[code] && nn > 0 && dg[ns] === 0) { ns++; nn--; }

  // Step 6: national number length and leading digit.
  if (nn < 1 || !(lens[code] & (1 << nn))) return -1;
  if (code !== 39 && dg[ns] === 0) return -1;
  if (code === 1 && (dg[ns] < 2 || dg[ns] > 9)) return -1;

  // Step 7: answer.
  out[o++] = 43;
  if (code >= 100) {
    out[o++] = 48 + ((code / 100) | 0);
    out[o++] = 48 + (((code / 10) | 0) % 10);
    out[o++] = 48 + (code % 10);
  } else if (code >= 10) {
    out[o++] = 48 + ((code / 10) | 0);
    out[o++] = 48 + (code % 10);
  } else {
    out[o++] = 48 + code;
  }
  for (let i = ns; i < n; i++) out[o++] = 48 + dg[i];
  out[o++] = 10;
  return o;
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const files = readdirSync(inputDir).filter((x) => x.endsWith('.in'));
if (files.length !== 1) throw new Error('expected exactly one input file');
const name = files[0];
const data = readFileSync(join(inputDir, name));
// Worst case: a 1-byte line ("\n") yields "INVALID\n" (8 bytes), so 8x + slack bounds the output.
const out = Buffer.allocUnsafe(data.length * 8 + 64);
let o = 0, line = 0;
for (let i = 0; i < data.length; i++) {
  if (data[i] === 10) {
    let end = i;
    if (end > line && data[end - 1] === 13) end--;
    const r = normalize(data, line, end, out, o);
    if (r < 0) {
      out[o++] = 73; out[o++] = 78; out[o++] = 86; out[o++] = 65;
      out[o++] = 76; out[o++] = 73; out[o++] = 68; out[o++] = 10;
    } else {
      o = r;
    }
    line = i + 1;
  }
}
if (line < data.length) {
  let end = data.length;
  if (end > line && data[end - 1] === 13) end--;
  const r = normalize(data, line, end, out, o);
  if (r < 0) {
    out[o++] = 73; out[o++] = 78; out[o++] = 86; out[o++] = 65;
    out[o++] = 76; out[o++] = 73; out[o++] = 68; out[o++] = 10;
  } else {
    o = r;
  }
}
writeFileSync(join(outputDir, name.slice(0, -3) + '.out'), out.subarray(0, o));
