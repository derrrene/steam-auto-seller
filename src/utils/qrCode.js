/**
 * Pure-JS, zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, EC Level M, Versions 1-12).
 * Runs 100% locally so sensitive otpauth:// 2FA secrets NEVER touch any external server.
 */

// GF(256) tables using QR Code primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsEncodeBlock(dataBytes, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < dataBytes.length; i++) {
    const factor = dataBytes[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// ISO/IEC 18004 EC Level M parameters for Versions 1..12:
// [version, ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data, alignCenters]
const VERSION_TABLE_M = [
  null,
  { v: 1, ec: 10, g1: 1, d1: 16, g2: 0, d2: 0, align: [] },
  { v: 2, ec: 16, g1: 1, d1: 28, g2: 0, d2: 0, align: [6, 18] },
  { v: 3, ec: 26, g1: 1, d1: 44, g2: 0, d2: 0, align: [6, 22] },
  { v: 4, ec: 18, g1: 2, d1: 32, g2: 0, d2: 0, align: [6, 26] },
  { v: 5, ec: 24, g1: 2, d1: 43, g2: 0, d2: 0, align: [6, 30] },
  { v: 6, ec: 16, g1: 4, d1: 27, g2: 0, d2: 0, align: [6, 34] },
  { v: 7, ec: 18, g1: 4, d1: 31, g2: 0, d2: 0, align: [6, 22, 38] },
  { v: 8, ec: 22, g1: 2, d1: 38, g2: 2, d2: 39, align: [6, 24, 42] },
  { v: 9, ec: 22, g1: 3, d1: 36, g2: 2, d2: 37, align: [6, 26, 46] },
  { v: 10, ec: 26, g1: 4, d1: 43, g2: 1, d2: 44, align: [6, 28, 50] },
  { v: 11, ec: 30, g1: 1, d1: 50, g2: 4, d2: 51, align: [6, 30, 54] },
  { v: 12, ec: 22, g1: 6, d1: 36, g2: 2, d2: 37, align: [6, 32, 58] },
];

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function computeFormatBitsM(maskIndex) {
  // EC Level M = 0b00
  const data = (0b00 << 3) | (maskIndex & 7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function selectVersionM(byteLen) {
  for (let v = 1; v < VERSION_TABLE_M.length; v++) {
    const spec = VERSION_TABLE_M[v];
    const totalDataBytes = spec.g1 * spec.d1 + spec.g2 * spec.d2;
    const countBits = v <= 9 ? 8 : 16;
    const maxDataBytes = Math.floor((totalDataBytes * 8 - 4 - countBits) / 8);
    if (byteLen <= maxDataBytes) {
      return spec;
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes; max supported is 287 bytes).`);
}

function buildCodewords(payloadBytes, spec) {
  const totalDataBytes = spec.g1 * spec.d1 + spec.g2 * spec.d2;
  const countBits = spec.v <= 9 ? 8 : 16;

  // Build bit buffer: 4-bit Byte mode (0100) + length + payload + terminator + pad bits + pad bytes
  const bits = [];
  const pushBits = (val, width) => {
    for (let i = width - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(payloadBytes.length, countBits);
  for (const b of payloadBytes) {
    pushBits(b, 8);
  }

  const maxBits = totalDataBytes * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataStream = new Uint8Array(totalDataBytes);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    dataStream[byteIdx++] = val;
  }
  const PAD = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalDataBytes) {
    dataStream[byteIdx++] = PAD[padIdx++ & 1];
  }

  // Split into RS blocks and compute EC bytes
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < spec.g1; i++) {
    const block = dataStream.subarray(offset, offset + spec.d1);
    offset += spec.d1;
    dataBlocks.push(block);
    ecBlocks.push(rsEncodeBlock(block, spec.ec));
  }
  for (let i = 0; i < spec.g2; i++) {
    const block = dataStream.subarray(offset, offset + spec.d2);
    offset += spec.d2;
    dataBlocks.push(block);
    ecBlocks.push(rsEncodeBlock(block, spec.ec));
  }

  // Interleave data codewords, then EC codewords
  const out = [];
  const maxDataLen = Math.max(spec.d1, spec.d2);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ec; i++) {
    for (const ec of ecBlocks) {
      out.push(ec[i]);
    }
  }
  return Uint8Array.from(out);
}

function createEmptyGrid(size) {
  return Array.from({ length: size }, () => new Uint8Array(size));
}

function placeFunctionPatterns(spec) {
  const size = 17 + 4 * spec.v;
  const modules = createEmptyGrid(size);
  const isFunction = createEmptyGrid(size);

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunction[r][c] = 1;
  };

  // Finder patterns (7x7 + 1-module white separator)
  const drawFinder = (topR, topC) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = topC + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.align;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cr = centers[i];
      const cc = centers[j];
      const isTopLeft = i === 0 && j === 0;
      const isTopRight = i === 0 && j === centers.length - 1;
      const isBottomLeft = i === centers.length - 1 && j === 0;
      if (isTopLeft || isTopRight || isBottomLeft) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true); // Mandatory dark module at (4*V + 9, 8)

  // Version info for V >= 7
  if (spec.v >= 7) {
    const vBits = computeVersionBits(spec.v);
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((vBits >> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  return { size, modules, isFunction };
}

function drawFormatBits(modules, size, maskIndex) {
  const bits = computeFormatBitsM(maskIndex);

  // First copy around top-left finder
  for (let i = 0; i <= 5; i++) modules[8][i] = (bits >> (14 - i)) & 1;
  modules[8][7] = (bits >> 8) & 1;
  modules[8][8] = (bits >> 7) & 1;
  modules[7][8] = (bits >> 6) & 1;
  for (let i = 0; i <= 5; i++) modules[5 - i][8] = (bits >> (5 - i)) & 1;

  // Second copy around bottom-left & top-right finders
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = (bits >> (14 - i)) & 1;
  for (let i = 0; i < 8; i++) modules[8][size - 8 + i] = (bits >> (7 - i)) & 1;
}

function placeDataBits(modules, isFunction, size, codewords) {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5; // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const col = rightCol - dc;
        if (isFunction[row][col]) continue;
        let dark = 0;
        if (bitIndex < totalBits) {
          dark = (codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        modules[row][col] = dark;
      }
    }
    upward = !upward;
  }
}

function computePenaltyScore(modules, size) {
  let penalty = 0;

  // Rule 1: runs of >= 5 same-colored modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runVal = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runVal) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runVal = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runVal) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like patterns 10111010000 or 00001011101
  const matchFinderLike = (arr) => {
    let count = 0;
    for (let i = 0; i <= arr.length - 11; i++) {
      const a =
        arr[i] === 1 &&
        arr[i + 1] === 0 &&
        arr[i + 2] === 1 &&
        arr[i + 3] === 1 &&
        arr[i + 4] === 1 &&
        arr[i + 5] === 0 &&
        arr[i + 6] === 1 &&
        arr[i + 7] === 0 &&
        arr[i + 8] === 0 &&
        arr[i + 9] === 0 &&
        arr[i + 10] === 0;
      const b =
        arr[i] === 0 &&
        arr[i + 1] === 0 &&
        arr[i + 2] === 0 &&
        arr[i + 3] === 0 &&
        arr[i + 4] === 1 &&
        arr[i + 5] === 0 &&
        arr[i + 6] === 1 &&
        arr[i + 7] === 1 &&
        arr[i + 8] === 1 &&
        arr[i + 9] === 0 &&
        arr[i + 10] === 1;
      if (a || b) count++;
    }
    return count;
  };
  for (let r = 0; r < size; r++) {
    penalty += 40 * matchFinderLike(modules[r]);
  }
  const colBuf = new Uint8Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = modules[r][c];
    penalty += 40 * matchFinderLike(colBuf);
  }

  // Rule 4: balance of dark vs light modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) darkCount += modules[r][c];
  }
  const pct = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/**
 * Generate a QR Code matrix for a UTF-8 string (EC Level M).
 */
export function generateQrMatrix(text) {
  const payloadBytes = Buffer.from(String(text || ''), 'utf8');
  if (payloadBytes.length === 0) {
    throw new Error('QR payload cannot be empty.');
  }

  const spec = selectVersionM(payloadBytes.length);
  const codewords = buildCodewords(payloadBytes, spec);
  const { size, modules: baseModules, isFunction } = placeFunctionPatterns(spec);
  placeDataBits(baseModules, isFunction, size, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let maskIdx = 0; maskIdx < 8; maskIdx++) {
    const maskFn = MASK_FNS[maskIdx];
    const candidate = baseModules.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r][c] && maskFn(r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    drawFormatBits(candidate, size, maskIdx);
    const score = computePenaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = maskIdx;
      bestGrid = candidate;
    }
  }

  return {
    version: spec.v,
    size,
    mask: bestMask,
    ecLevel: 'M',
    modules: bestGrid,
    isFunction,
  };
}

/**
 * Render a crisp vector SVG QR Code with mandatory 4-module white quiet zone.
 */
export function generateQrSvg(text, { quietZone = 4, darkColor = '#000000', lightColor = '#ffffff' } = {}) {
  const { size, modules } = generateQrMatrix(text);
  const qz = Math.max(2, Number(quietZone) || 4);
  const total = size + qz * 2;

  const pathParts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        pathParts.push(`M${c + qz},${r + qz}h1v1h-1z`);
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="2FA QR Code">` +
    `<rect width="${total}" height="${total}" fill="${lightColor}"/>` +
    `<path fill="${darkColor}" d="${pathParts.join('')}"/>` +
    `</svg>`
  );
}

/**
 * Render a QR Code as a data:image/svg+xml;base64,... URI suitable for <img src="..."> with strict CSP.
 */
export function generateQrDataUrl(text, options = {}) {
  const svg = generateQrSvg(text, options);
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
