/* Minimal QR Code encoder (byte mode, error correction level L, versions 1–40).
 *
 * This is a dependency-free implementation of ISO/IEC 18004. It is used for
 * shareable invite links, contact cards and app links without calling any
 * third-party image service. The encoder picks the smallest version that fits,
 * builds Reed–Solomon blocks, applies the best mask and returns a boolean
 * module matrix ready for SVG/canvas rendering.
 */
const ECC_PER_BLOCK_L = [
    7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28,
    28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
];
const NUM_BLOCKS_L = [
    1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8,
    8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
];
const ALIGN_POS = [
    [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
    [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82],
    [6, 30, 58, 86], [6, 34, 62, 90], [6, 28, 50, 72, 94], [6, 26, 50, 74, 98], [6, 30, 54, 78, 102],
    [6, 28, 54, 80, 106], [6, 32, 58, 84, 110], [6, 30, 58, 86, 114], [6, 34, 62, 90, 118],
    [6, 26, 50, 74, 98, 122], [6, 30, 54, 78, 102, 126], [6, 26, 52, 78, 104, 130],
    [6, 30, 56, 82, 108, 134], [6, 34, 60, 86, 112, 138], [6, 30, 58, 86, 114, 142],
    [6, 34, 62, 90, 118, 146], [6, 30, 54, 78, 102, 126, 150], [6, 24, 50, 76, 102, 128, 154],
    [6, 28, 54, 80, 106, 132, 158], [6, 32, 58, 84, 110, 136, 162], [6, 26, 54, 82, 110, 138, 166],
    [6, 30, 58, 86, 114, 142, 170],
];
const ECL_L_FORMAT_BITS = 1;

function numRawDataModules(version) {
    let result = (16 * version + 128) * version + 64;
    if (version >= 2) {
        const numAlign = Math.floor(version / 7) + 2;
        result -= (25 * numAlign - 10) * numAlign - 55;
        if (version >= 7)
            result -= 36;
    }
    return result;
}
function totalCodewords(version) {
    return Math.floor(numRawDataModules(version) / 8);
}
function dataCodewords(version) {
    return totalCodewords(version) - ECC_PER_BLOCK_L[version - 1] * NUM_BLOCKS_L[version - 1];
}
export function qrByteCapacity(version) {
    const bits = dataCodewords(version) * 8;
    const countBits = version <= 9 ? 8 : 16;
    return Math.floor((bits - 4 - countBits) / 8);
}
function chooseVersion(bytes) {
    for (let v = 1; v <= 40; v++) {
        if (bytes.length <= qrByteCapacity(v))
            return v;
    }
    throw new Error("QR payload is too large (" + bytes.length + " bytes)");
}
/* ---------- Reed–Solomon over GF(256), primitive polynomial 0x11D ---------- */
function gfMultiply(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
        z = (z << 1) ^ ((z >>> 7) * 0x11d);
        z ^= ((y >>> i) & 1) * x;
    }
    return z & 0xff;
}
function rsDivisor(degree) {
    const result = new Uint8Array(degree);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
        for (let j = 0; j < degree; j++) {
            result[j] = gfMultiply(result[j], root);
            if (j + 1 < degree)
                result[j] ^= result[j + 1];
        }
        root = gfMultiply(root, 0x02);
    }
    return result;
}
function rsRemainder(data, divisor) {
    const result = new Uint8Array(divisor.length);
    for (const b of data) {
        const factor = b ^ result[0];
        result.copyWithin(0, 1);
        result[result.length - 1] = 0;
        for (let i = 0; i < divisor.length; i++)
            result[i] ^= gfMultiply(divisor[i], factor);
    }
    return result;
}
/* ---------- Codeword construction ---------- */
function buildCodewords(bytes, version) {
    const bits = [];
    const pushBits = (value, len) => {
        for (let i = len - 1; i >= 0; i--)
            bits.push((value >>> i) & 1);
    };
    pushBits(0b0100, 4); // byte mode
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes)
        pushBits(b, 8);
    const capacityBits = dataCodewords(version) * 8;
    const terminator = Math.min(4, capacityBits - bits.length);
    for (let i = 0; i < terminator; i++)
        bits.push(0);
    while (bits.length % 8 !== 0)
        bits.push(0);
    const data = new Uint8Array(capacityBits / 8);
    for (let i = 0; i < data.length; i++) {
        let value = 0;
        for (let j = 0; j < 8; j++)
            value = (value << 1) | bits[i * 8 + j];
        data[i] = value;
    }
    for (let i = bits.length / 8, pad = 0; i < data.length; i++, pad++)
        data[i] = pad % 2 === 0 ? 0xec : 0x11;
    const numBlocks = NUM_BLOCKS_L[version - 1];
    const eccLen = ECC_PER_BLOCK_L[version - 1];
    const rawCodewords = totalCodewords(version);
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);
    const divisor = rsDivisor(eccLen);
    const blocks = [];
    let offset = 0;
    for (let i = 0; i < numBlocks; i++) {
        const dataLen = shortBlockLen - eccLen + (i < numShortBlocks ? 0 : 1);
        const chunk = data.subarray(offset, offset + dataLen);
        offset += dataLen;
        blocks.push({ data: chunk, ecc: rsRemainder(chunk, divisor) });
    }
    const out = new Uint8Array(rawCodewords);
    let k = 0;
    const maxData = shortBlockLen - eccLen + 1;
    for (let i = 0; i < maxData; i++) {
        for (const block of blocks) {
            if (i < block.data.length)
                out[k++] = block.data[i];
        }
    }
    for (let i = 0; i < eccLen; i++) {
        for (const block of blocks)
            out[k++] = block.ecc[i];
    }
    return out;
}
/* ---------- Matrix construction ---------- */
function makeMatrix(version, codewords) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunction = Array.from({ length: size }, () => new Uint8Array(size));
    const setFn = (x, y, dark) => {
        if (x < 0 || y < 0 || x >= size || y >= size)
            return;
        modules[y][x] = dark ? 1 : 0;
        isFunction[y][x] = 1;
    };
    // Timing patterns first; finders overwrite their ends below.
    for (let i = 0; i < size; i++) {
        setFn(6, i, i % 2 === 0);
        setFn(i, 6, i % 2 === 0);
    }
    const drawFinder = (cx, cy) => {
        for (let dy = -4; dy <= 4; dy++) {
            for (let dx = -4; dx <= 4; dx++) {
                const dist = Math.max(Math.abs(dx), Math.abs(dy));
                setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4);
            }
        }
    };
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);
    const align = ALIGN_POS[version - 1];
    for (let i = 0; i < align.length; i++) {
        for (let j = 0; j < align.length; j++) {
            if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0))
                continue;
            const cx = align[i];
            const cy = align[j];
            for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++)
                    setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
            }
        }
    }
    // Reserve format information areas before placing data.
    drawFormatBits(modules, isFunction, size, 0);
    if (version >= 7)
        drawVersionBits(modules, isFunction, size, version);
    // Place data bits zig-zagging from bottom-right.
    let bitIndex = 0;
    const totalBits = codewords.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6)
            right = 5;
        const upward = ((right + 1) & 2) === 0;
        for (let vert = 0; vert < size; vert++) {
            for (let j = 0; j < 2; j++) {
                const x = right - j;
                const y = upward ? size - 1 - vert : vert;
                if (!isFunction[y][x]) {
                    let dark = 0;
                    if (bitIndex < totalBits) {
                        dark = (codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
                        bitIndex++;
                    }
                    modules[y][x] = dark;
                }
            }
        }
    }
    return { size, modules, isFunction };
}
function maskBit(mask, x, y) {
    switch (mask) {
        case 0: return (x + y) % 2 === 0;
        case 1: return y % 2 === 0;
        case 2: return x % 3 === 0;
        case 3: return (x + y) % 3 === 0;
        case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
        case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
        case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
        default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    }
}
function applyMask(matrix, mask) {
    const { size, modules, isFunction } = matrix;
    const out = modules.map((row) => row.slice());
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            if (!isFunction[y][x] && maskBit(mask, x, y))
                out[y][x] ^= 1;
        }
    }
    return out;
}
function formatBits(mask) {
    const data = (ECL_L_FORMAT_BITS << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++)
        rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
}
function drawFormatBits(modules, isFunction, size, mask) {
    const bits = formatBits(mask);
    const set = (x, y, dark) => {
        modules[y][x] = dark ? 1 : 0;
        isFunction[y][x] = 1;
    };
    const get = (i) => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++)
        set(8, i, get(i));
    set(8, 7, get(6));
    set(8, 8, get(7));
    set(7, 8, get(8));
    for (let i = 9; i < 15; i++)
        set(14 - i, 8, get(i));
    for (let i = 0; i < 8; i++)
        set(size - 1 - i, 8, get(i));
    for (let i = 8; i < 15; i++)
        set(8, size - 15 + i, get(i));
    set(8, size - 8, true); // fixed dark module
}
function drawVersionBits(modules, isFunction, size, version) {
    let rem = version;
    for (let i = 0; i < 12; i++)
        rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
        const dark = ((bits >>> i) & 1) !== 0;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        modules[b][a] = dark ? 1 : 0;
        isFunction[b][a] = 1;
        modules[a][b] = dark ? 1 : 0;
        isFunction[a][b] = 1;
    }
}
/* ---------- Mask penalty (ISO 18004 rules 1–4) ---------- */
function penalty(modules, size) {
    let score = 0;
    const lineScore = (get) => {
        let s = 0;
        let runColor = -1;
        let runLen = 0;
        for (let i = 0; i < size; i++) {
            const c = get(i);
            if (c === runColor) {
                runLen++;
            }
            else {
                if (runLen >= 5)
                    s += runLen - 2;
                runColor = c;
                runLen = 1;
            }
        }
        if (runLen >= 5)
            s += runLen - 2;
        // Finder-like 1:1:3:1:1 patterns with four light modules on either side.
        const pattern = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
        const rev = pattern.slice().reverse();
        for (let i = 0; i <= size - 11; i++) {
            let ok = true;
            let okRev = true;
            for (let j = 0; j < 11; j++) {
                const c = get(i + j);
                if (c !== pattern[j])
                    ok = false;
                if (c !== rev[j])
                    okRev = false;
            }
            if (ok || okRev)
                s += 40;
        }
        return s;
    };
    for (let y = 0; y < size; y++)
        score += lineScore((x) => modules[y][x]);
    for (let x = 0; x < size; x++)
        score += lineScore((y) => modules[y][x]);
    let dark = 0;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            dark += modules[y][x];
            if (x < size - 1 && y < size - 1) {
                const c = modules[y][x];
                if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1])
                    score += 3;
            }
        }
    }
    const total = size * size;
    const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
    score += k * 10;
    return score;
}
/** Encode text/bytes into a QR module matrix. Returns { version, size, modules }. */
export function makeQr(input) {
    const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input ?? ""));
    const version = chooseVersion(bytes);
    const codewords = buildCodewords(bytes, version);
    const base = makeMatrix(version, codewords);
    let bestMask = 0;
    let bestScore = Infinity;
    let bestModules = null;
    for (let mask = 0; mask < 8; mask++) {
        const candidate = applyMask(base, mask);
        drawFormatBits(candidate, base.isFunction.map((row) => row.slice()), base.size, mask);
        const score = penalty(candidate, base.size);
        if (score < bestScore) {
            bestScore = score;
            bestMask = mask;
            bestModules = candidate;
        }
    }
    return { version, size: base.size, mask: bestMask, modules: bestModules };
}
