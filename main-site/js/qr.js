// Tiny self-contained QR code encoder (byte mode, versions 1-10, ECC L/M/Q/H).
// qrSvg() returns a scalable SVG string; qrMatrix() returns the raw module grid.

// ECC codewords per block and block counts, indexed by version - 1.
const ECC_PER_BLOCK = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};
const NUM_BLOCKS = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};
const FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };
const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const ALIGN = [
  [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];
const MAX_VERSION = 10;

// GF(256) log/antilog tables (polynomial 0x11D).
const EXP = new Array(512);
const LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

// Reed-Solomon remainder of data divided by the generator of the given degree.
function rsRemainder(data, degree) {
  let gen = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], EXP[i]);
    }
    gen = next;
  }
  const rem = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] ^= gfMul(gen[i + 1], factor);
  }
  return rem;
}

function utf8Bytes(text) {
  return Array.from(new TextEncoder().encode(String(text)));
}

// Build the final interleaved data + ECC codeword sequence.
function buildCodewords(bytes, ecc, version) {
  const total = TOTAL_CODEWORDS[version - 1];
  const eccLen = ECC_PER_BLOCK[ecc][version - 1];
  const nBlocks = NUM_BLOCKS[ecc][version - 1];
  const dataCap = total - eccLen * nBlocks;

  const bits = [];
  const push = (value, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capBits = dataCap * 8;
  push(0, Math.min(4, capBits - bits.length));
  while (bits.length % 8) bits.push(0);
  for (let pad = 0xec; bits.length < capBits; pad ^= 0xec ^ 0x11) push(pad, 8);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    data.push(v);
  }

  // Split into blocks (short blocks first), add ECC, then interleave.
  const shortCount = nBlocks - (total % nBlocks);
  const shortLen = Math.floor(total / nBlocks);
  const blocks = [];
  let pos = 0;
  for (let i = 0; i < nBlocks; i++) {
    const dLen = shortLen - eccLen + (i < shortCount ? 0 : 1);
    const d = data.slice(pos, pos + dLen);
    pos += dLen;
    blocks.push({ d, e: rsRemainder(d, eccLen) });
  }
  const out = [];
  const maxData = shortLen - eccLen + 1;
  for (let i = 0; i < maxData; i++) {
    for (const blk of blocks) if (i < blk.d.length) out.push(blk.d[i]);
  }
  for (let i = 0; i < eccLen; i++) for (const blk of blocks) out.push(blk.e[i]);
  return out;
}

function bchRemainder(value, poly, degree) {
  let rem = value << degree;
  const topBit = 31 - Math.clz32(poly);
  for (let i = 31 - Math.clz32(rem || 1); i >= topBit; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - topBit);
  }
  return rem;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

// Standard four-rule mask penalty score.
function penalty(m) {
  const n = m.length;
  let score = 0;
  // Rule 1: runs of 5+ same-colour modules; rule 3: finder-like patterns.
  const pat = [1, 0, 1, 1, 1, 0, 1];
  const scanLine = (get) => {
    let run = 1;
    for (let i = 1; i < n; i++) {
      if (get(i) === get(i - 1)) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
    for (let i = 0; i + 7 <= n; i++) {
      let ok = true;
      for (let k = 0; k < 7 && ok; k++) if ((get(i + k) ? 1 : 0) !== pat[k]) ok = false;
      if (!ok) continue;
      const light = (a, b) => {
        for (let k = a; k < b; k++) if (k >= 0 && k < n && get(k)) return false;
        return true;
      };
      // Four light modules on either side (edges count as light).
      if (light(i - 4, i)) score += 40;
      if (light(i + 7, i + 11)) score += 40;
    }
  };
  for (let y = 0; y < n; y++) scanLine((x) => m[y][x]);
  for (let x = 0; x < n; x++) scanLine((y) => m[y][x]);
  // Rule 2: 2x2 blocks of the same colour.
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3;
    }
  }
  // Rule 4: dark/light balance.
  let dark = 0;
  for (const row of m) for (const c of row) if (c) dark++;
  const k = Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1;
  return score + k * 10;
}

// Encode text and return { size, modules } (modules[y][x] is true when dark).
export function qrMatrix(text, ecc = "M") {
  if (!ECC_PER_BLOCK[ecc]) throw new Error(`QR: unknown error correction level "${ecc}"`);
  const bytes = utf8Bytes(text);
  let version = 0;
  for (let v = 1; v <= MAX_VERSION; v++) {
    const cap = TOTAL_CODEWORDS[v - 1] - ECC_PER_BLOCK[ecc][v - 1] * NUM_BLOCKS[ecc][v - 1];
    const needBits = 4 + (v < 10 ? 8 : 16) + bytes.length * 8;
    if (needBits <= cap * 8) {
      version = v;
      break;
    }
  }
  if (!version) {
    throw new Error(`QR: text too long (${bytes.length} bytes) for version ${MAX_VERSION} at level ${ecc}`);
  }

  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => {
    modules[y][x] = dark;
    fn[y][x] = true;
  };

  // Timing patterns.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Finder patterns with separators.
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  // Alignment patterns.
  const pos = ALIGN[version - 1];
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      const last = pos.length - 1;
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  // Reserve format areas (real bits are written per mask below).
  const drawFormat = (mask) => {
    const data = (FORMAT_BITS[ecc] << 3) | mask;
    const bits = ((data << 10) | bchRemainder(data, 0x537, 10)) ^ 0x5412;
    const bit = (i) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);
  // Version info (version 7 and up).
  if (version >= 7) {
    const bits = (version << 12) | bchRemainder(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }

  // Place codeword bits in the zigzag order.
  const codewords = buildCodewords(bytes, ecc, version);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!fn[y][x] && bitIdx < codewords.length * 8) {
          modules[y][x] = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
      }
    }
  }

  // Try every mask, keep the lowest penalty.
  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!fn[y][x] && MASKS[mask](x, y)) modules[y][x] = !modules[y][x];
      }
    }
    drawFormat(mask);
    const score = penalty(modules);
    if (score < bestScore) {
      bestScore = score;
      best = modules.map((row) => row.slice());
    }
    // Undo this mask.
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!fn[y][x] && MASKS[mask](x, y)) modules[y][x] = !modules[y][x];
      }
    }
  }
  return { size, modules: best };
}

// Render text as an SVG string that scales to its container.
export function qrSvg(text, { ecc = "M", quietZone = 4 } = {}) {
  const { size, modules } = qrMatrix(text, ecc);
  const total = size + quietZone * 2;
  let d = "";
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!modules[y][x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < size && modules[y][x]) x++;
      d += `M${start + quietZone} ${y + quietZone}h${x - start}v1h-${x - start}z`;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="QR code">` +
    `<rect width="${total}" height="${total}" fill="#fff"/>` +
    `<path fill="#000" d="${d}"/></svg>`
  );
}
