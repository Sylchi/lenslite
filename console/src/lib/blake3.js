/* Dependency-free BLAKE3 (32-byte output) for content-addressed WASI
 * manifest hashes and dependency references. */
const IV = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;
function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
}
function g(s, a, b, c, d, mx, my) {
    s[a] = (s[a] + s[b] + mx) >>> 0;
    s[d] = rotr(s[d] ^ s[a], 16);
    s[c] = (s[c] + s[d]) >>> 0;
    s[b] = rotr(s[b] ^ s[c], 12);
    s[a] = (s[a] + s[b] + my) >>> 0;
    s[d] = rotr(s[d] ^ s[a], 8);
    s[c] = (s[c] + s[d]) >>> 0;
    s[b] = rotr(s[b] ^ s[c], 7);
}
function compressWords(cv, blockWords, counter, blockLen, flags) {
    const s = new Uint32Array(16);
    s.set(cv.subarray(0, 8), 0);
    s[8] = IV[0];
    s[9] = IV[1];
    s[10] = IV[2];
    s[11] = IV[3];
    s[12] = counter >>> 0;
    s[13] = Math.floor(counter / 0x100000000) >>> 0;
    s[14] = blockLen >>> 0;
    s[15] = flags >>> 0;
    let m = blockWords.slice();
    for (let round = 0; round < 7; round++) {
        g(s, 0, 4, 8, 12, m[0], m[1]);
        g(s, 1, 5, 9, 13, m[2], m[3]);
        g(s, 2, 6, 10, 14, m[4], m[5]);
        g(s, 3, 7, 11, 15, m[6], m[7]);
        g(s, 0, 5, 10, 15, m[8], m[9]);
        g(s, 1, 6, 11, 12, m[10], m[11]);
        g(s, 2, 7, 8, 13, m[12], m[13]);
        g(s, 3, 4, 9, 14, m[14], m[15]);
        if (round < 6) {
            const next = new Uint32Array(16);
            for (let i = 0; i < 16; i++)
                next[i] = m[MSG_PERMUTATION[i]];
            m = next;
        }
    }
    const out = new Uint32Array(16);
    for (let i = 0; i < 8; i++) {
        out[i] = (s[i] ^ s[i + 8]) >>> 0;
        out[i + 8] = (s[i + 8] ^ cv[i]) >>> 0;
    }
    return out;
}
function compressCv(cv, blockWords, counter, blockLen, flags) {
    return compressWords(cv, blockWords, counter, blockLen, flags).slice(0, 8);
}
function blockWords(block) {
    const words = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
        const p = i * 4;
        const w = ((block[p] | 0) |
            ((block[p + 1] | 0) << 8) |
            ((block[p + 2] | 0) << 16) |
            ((block[p + 3] | 0) << 24)) >>>
            0;
        words[i] = block[p] === undefined ? 0 : w;
    }
    return words;
}
function chunkOutput(chunk, counter) {
    const blockCount = Math.max(1, Math.ceil(chunk.length / BLOCK_LEN));
    let cv = IV.slice();
    for (let i = 0; i < blockCount; i++) {
        const start = i * BLOCK_LEN;
        const end = Math.min(chunk.length, start + BLOCK_LEN);
        const len = end - start;
        const padded = new Uint8Array(BLOCK_LEN);
        if (len > 0)
            padded.set(chunk.subarray(start, end), 0);
        const words = blockWords(padded);
        let flags = 0;
        if (i === 0)
            flags |= CHUNK_START;
        if (i === blockCount - 1)
            flags |= CHUNK_END;
        if (i < blockCount - 1) {
            cv = compressCv(cv, words, counter, len, flags);
        }
        else {
            return { inputCv: cv, words, counter, blockLen: len, flags };
        }
    }
    throw new Error("unreachable BLAKE3 chunk state");
}
function outputWords(out, root) {
    return compressWords(out.inputCv, out.words, out.counter, out.blockLen, out.flags | (root ? ROOT : 0));
}
function parentOutput(left, right) {
    const words = new Uint32Array(16);
    words.set(left.subarray(0, 8), 0);
    words.set(right.subarray(0, 8), 8);
    return { inputCv: IV.slice(), words, counter: 0, blockLen: BLOCK_LEN, flags: PARENT };
}
export function blake3Bytes(input) {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
    const chunkCount = Math.max(1, Math.ceil(bytes.length / CHUNK_LEN));
    if (chunkCount === 1) {
        const out = outputWords(chunkOutput(bytes, 0), true);
        const digest = new Uint8Array(32);
        const view = new DataView(digest.buffer);
        for (let i = 0; i < 8; i++)
            view.setUint32(i * 4, out[i], true);
        return digest;
    }
    const cvs = [];
    for (let i = 0; i < chunkCount; i++) {
        const chunk = bytes.subarray(i * CHUNK_LEN, Math.min(bytes.length, (i + 1) * CHUNK_LEN));
        const out = chunkOutput(chunk, i);
        cvs.push(outputWords(out, false).slice(0, 8));
    }
    while (cvs.length > 1) {
        if (cvs.length === 2) {
            const out = outputWords(parentOutput(cvs[0], cvs[1]), true);
            const digest = new Uint8Array(32);
            const view = new DataView(digest.buffer);
            for (let i = 0; i < 8; i++)
                view.setUint32(i * 4, out[i], true);
            return digest;
        }
        const next = [];
        for (let i = 0; i < cvs.length; i += 2) {
            if (i + 1 < cvs.length) {
                next.push(outputWords(parentOutput(cvs[i], cvs[i + 1]), false).slice(0, 8));
            }
            else {
                next.push(cvs[i]);
            }
        }
        cvs.length = 0;
        for (const cv of next)
            cvs.push(cv);
    }
    throw new Error("unreachable BLAKE3 tree state");
}
export function blake3Hex(input) {
    const digest = blake3Bytes(input);
    let out = "";
    for (let i = 0; i < digest.length; i++)
        out += digest[i].toString(16).padStart(2, "0");
    return out;
}
