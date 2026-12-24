/* Versioned WASI module manifest: a compiled-in custom section describing a
 * module's identity, capabilities, hardware identifiers and UI surface, with
 * BLAKE3-only content-addressed dependency references. */
import { blake3Hex } from "./blake3";
export const WASI_MANIFEST_SCHEMA = "lenslite.wasi.manifest/v1";
export const WASI_MANIFEST_SECTION = "lens.manifest";
export const WASI_UI_PROTOCOL = "lenslite-ui/v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEX64 = /^[0-9a-f]{64}$/;
function isRecord(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
function onlyKeys(obj, allowed, path, errors) {
    for (const key of Object.keys(obj)) {
        if (!allowed.includes(key))
            errors.push(path + " has unsupported field '" + key + "'");
    }
}
function normalizeHexId(value) {
    return value.toLowerCase().startsWith("0x") ? "0x" + value.slice(2).toLowerCase() : "0x" + value.toLowerCase();
}
/** Validate and canonicalize a manifest object. Returns field-level errors. */
export function validateWasiManifest(input) {
    const errors = [];
    if (!isRecord(input))
        return { ok: false, errors: ["manifest must be a JSON object"] };
    onlyKeys(input, ["schema", "id", "name", "version", "category", "runtime", "vendor", "devices", "provides", "requires", "dependencies", "ui"], "manifest", errors);
    if (input.schema !== WASI_MANIFEST_SCHEMA) {
        errors.push("schema must be '" + WASI_MANIFEST_SCHEMA + "'");
    }
    if (typeof input.id !== "string" || !/^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/.test(input.id)) {
        errors.push("id must be a lowercase module name");
    }
    if (typeof input.name !== "string" || !input.name.trim()) {
        errors.push("name must be a non-empty string");
    }
    if (typeof input.version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(input.version)) {
        errors.push("version must start with a letter or digit and use letters, digits, dot, dash or underscore");
    }
    if (typeof input.category !== "string" || !/^[a-z][a-z0-9.-]{0,63}$/.test(input.category)) {
        errors.push("category must be a lowercase dotted identifier");
    }
    if (input.runtime !== undefined && (typeof input.runtime !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.runtime))) {
        errors.push("runtime must be a lowercase runtime identifier");
    }
    let vendor = { id: "" };
    if (!isRecord(input.vendor)) {
        errors.push("vendor must be an object with an id");
    }
    else {
        onlyKeys(input.vendor, ["id", "name"], "vendor", errors);
        if (typeof input.vendor.id !== "string" || !/^[a-z0-9][-a-z0-9.]{0,63}$/.test(input.vendor.id)) {
            errors.push("vendor.id must be a lowercase identifier");
        }
        if (input.vendor.name !== undefined && (typeof input.vendor.name !== "string" || !input.vendor.name.trim())) {
            errors.push("vendor.name must be a non-empty string when present");
        }
        vendor = input.vendor.name
            ? { id: String(input.vendor.id || ""), name: String(input.vendor.name) }
            : { id: String(input.vendor.id || "") };
    }
    const devices = [];
    if (!Array.isArray(input.devices)) {
        errors.push("devices must be an array");
    }
    else {
        input.devices.forEach((raw, index) => {
            const path = "devices[" + index + "]";
            if (!isRecord(raw)) {
                errors.push(path + " must be an object");
                return;
            }
            onlyKeys(raw, ["bus", "class", "vendorIds", "productIds"], path, errors);
            if (typeof raw.bus !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(raw.bus)) {
                errors.push(path + ".bus must be a lowercase bus identifier");
            }
            if (raw.class !== undefined && (typeof raw.class !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(raw.class))) {
                errors.push(path + ".class must be a lowercase device class");
            }
            const parseIds = (value, field, required) => {
                if (value === undefined && !required)
                    return [];
                if (!Array.isArray(value) || (required && !value.length)) {
                    errors.push(path + "." + field + " must be a non-empty array of hex identifiers");
                    return [];
                }
                const seen = new Set();
                const out = [];
                for (const item of value) {
                    if (typeof item !== "string" || !/^(0[xX])?[0-9a-fA-F]{1,8}$/.test(item)) {
                        errors.push(path + "." + field + " contains an invalid hex identifier");
                        continue;
                    }
                    const normalized = normalizeHexId(item);
                    if (!seen.has(normalized)) {
                        seen.add(normalized);
                        out.push(normalized);
                    }
                }
                return out.sort();
            };
            const vendorIds = parseIds(raw.vendorIds, "vendorIds", true);
            const productIds = parseIds(raw.productIds, "productIds", false);
            const device = {
                bus: String(raw.bus || ""),
                vendorIds,
                productIds,
            };
            if (typeof raw.class === "string" && raw.class)
                device.class = raw.class;
            devices.push(device);
        });
        devices.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    const parseCapabilities = (value, field, required) => {
        if (!Array.isArray(value)) {
            errors.push(field + " must be an array");
            return [];
        }
        if (required && !value.length)
            errors.push(field + " must declare at least one capability");
        const seen = new Set();
        const out = [];
        for (const item of value) {
            if (typeof item !== "string" || !/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/.test(item)) {
                errors.push(field + " contains an invalid capability contract");
                continue;
            }
            if (seen.has(item)) {
                errors.push(field + " contains duplicate capability '" + item + "'");
                continue;
            }
            seen.add(item);
            out.push(item);
        }
        return out.sort();
    };
    const provides = parseCapabilities(input.provides, "provides", true);
    const requires = parseCapabilities(input.requires, "requires", false);
    const dependencies = [];
    if (!Array.isArray(input.dependencies)) {
        errors.push("dependencies must be an array");
    }
    else {
        const seen = new Set();
        input.dependencies.forEach((raw, index) => {
            const path = "dependencies[" + index + "]";
            if (typeof raw === "string") {
                errors.push(path + " must be an object with a blake3 hash, not a string reference");
                return;
            }
            if (!isRecord(raw)) {
                errors.push(path + " must be an object with a blake3 hash");
                return;
            }
            if ("sha256" in raw || "url" in raw || "name" in raw) {
                errors.push(path + " is content-addressed by blake3 only");
            }
            onlyKeys(raw, ["blake3"], path, errors);
            if (typeof raw.blake3 !== "string" || !HEX64.test(raw.blake3)) {
                errors.push(path + ".blake3 must be a 64-character lowercase BLAKE3 hex digest");
                return;
            }
            if (seen.has(raw.blake3)) {
                errors.push("dependencies contains duplicate blake3 hash " + raw.blake3.slice(0, 12) + "…");
                return;
            }
            seen.add(raw.blake3);
            dependencies.push({ blake3: raw.blake3 });
        });
        dependencies.sort((a, b) => a.blake3.localeCompare(b.blake3));
    }
    let ui;
    if (input.ui !== undefined) {
        if (!isRecord(input.ui)) {
            errors.push("ui must be an object");
        }
        else {
            onlyKeys(input.ui, ["protocol", "surface"], "ui", errors);
            if (input.ui.protocol !== WASI_UI_PROTOCOL) {
                errors.push("ui.protocol must be '" + WASI_UI_PROTOCOL + "'");
            }
            if (typeof input.ui.surface !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.ui.surface)) {
                errors.push("ui.surface must be a lowercase surface identifier");
            }
            ui = { protocol: String(input.ui.protocol || ""), surface: String(input.ui.surface || "") };
        }
    }
    if (errors.length)
        return { ok: false, errors };
    const manifest = {
        schema: WASI_MANIFEST_SCHEMA,
        id: input.id,
        name: input.name,
        version: input.version,
        category: input.category,
        vendor,
        devices,
        provides,
        requires,
        dependencies,
    };
    if (input.runtime !== undefined)
        manifest.runtime = input.runtime;
    if (ui)
        manifest.ui = ui;
    return { ok: true, manifest, errors: [] };
}
export function canonicalizeWasiManifest(manifest) {
    const validated = validateWasiManifest(manifest);
    if (!validated.ok || !validated.manifest) {
        throw new Error("invalid WASI manifest: " + validated.errors.join("; "));
    }
    return validated.manifest;
}
export function canonicalWasiManifestJson(manifest) {
    return JSON.stringify(canonicalizeWasiManifest(manifest));
}
/** Encode a canonical manifest into the bytes stored in `lens.manifest`. */
export function encodeWasiManifest(manifest) {
    return encoder.encode(canonicalWasiManifestJson(manifest));
}
export function manifestBlake3(manifest) {
    return blake3Hex(encodeWasiManifest(manifest));
}
export function manifestDependencyHashes(manifest) {
    return (manifest.dependencies || []).map((d) => d.blake3);
}
function readUleb(bytes, start) {
    let value = 0;
    let scale = 1;
    let pos = start;
    for (let i = 0; i < 5; i++) {
        if (pos >= bytes.length)
            throw new Error("unexpected end of wasm while reading LEB128");
        const byte = bytes[pos++];
        value += (byte & 0x7f) * scale;
        if ((byte & 0x80) === 0)
            return { value, next: pos };
        scale *= 128;
    }
    throw new Error("invalid LEB128 integer in wasm");
}
function encodeUleb(value) {
    const out = [];
    let n = value >>> 0;
    do {
        let byte = n & 0x7f;
        n >>>= 7;
        if (n)
            byte |= 0x80;
        out.push(byte);
    } while (n);
    return new Uint8Array(out);
}
function scanWasmSections(bytes) {
    if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
        throw new Error("not a wasm binary");
    }
    if (bytes[4] !== 0x01 || bytes[5] !== 0x00 || bytes[6] !== 0x00 || bytes[7] !== 0x00) {
        throw new Error("unsupported wasm binary version");
    }
    const sections = [];
    let pos = 8;
    while (pos < bytes.length) {
        const rawStart = pos;
        const id = bytes[pos++];
        const size = readUleb(bytes, pos);
        const payloadStart = size.next;
        const payloadEnd = payloadStart + size.value;
        if (payloadEnd > bytes.length)
            throw new Error("wasm section extends past end of file");
        sections.push({ id, rawStart, rawEnd: payloadEnd, payloadStart, payloadEnd });
        pos = payloadEnd;
    }
    return sections;
}
function customSections(bytes) {
    const out = [];
    for (const section of scanWasmSections(bytes)) {
        if (section.id !== 0)
            continue;
        const nameLen = readUleb(bytes, section.payloadStart);
        const nameEnd = nameLen.next + nameLen.value;
        if (nameEnd > section.payloadEnd)
            throw new Error("custom section name extends past section");
        const name = decoder.decode(bytes.subarray(nameLen.next, nameEnd));
        out.push({
            ...section,
            name,
            payload: bytes.subarray(nameEnd, section.payloadEnd),
        });
    }
    return out;
}
export function parseWasiManifest(bytes) {
    try {
        const sections = customSections(bytes).filter((s) => s.name === WASI_MANIFEST_SECTION);
        if (!sections.length)
            return { ok: false, error: "wasm image has no '" + WASI_MANIFEST_SECTION + "' custom section" };
        if (sections.length > 1)
            return { ok: false, error: "wasm image has multiple '" + WASI_MANIFEST_SECTION + "' custom sections" };
        const payload = sections[0].payload.slice();
        let parsed;
        try {
            parsed = JSON.parse(decoder.decode(payload));
        }
        catch {
            return { ok: false, error: "manifest custom section is not valid UTF-8 JSON", payload };
        }
        const checked = validateWasiManifest(parsed);
        if (!checked.ok || !checked.manifest) {
            return { ok: false, error: checked.errors.join("; "), payload };
        }
        const canonical = checked.manifest;
        const encoded = encodeWasiManifest(canonical);
        return {
            ok: true,
            manifest: canonical,
            payload: encoded,
            blake3: blake3Hex(encoded),
        };
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}
function buildCustomSection(name, payload) {
    const nameBytes = encoder.encode(name);
    const nameLen = encodeUleb(nameBytes.length);
    const bodyLen = nameLen.length + nameBytes.length + payload.length;
    const size = encodeUleb(bodyLen);
    const out = new Uint8Array(1 + size.length + bodyLen);
    let pos = 0;
    out[pos++] = 0;
    out.set(size, pos);
    pos += size.length;
    out.set(nameLen, pos);
    pos += nameLen.length;
    out.set(nameBytes, pos);
    pos += nameBytes.length;
    out.set(payload, pos);
    return out;
}
/** Append or replace the compiled manifest custom section while preserving
 * all other wasm sections byte-for-byte. */
export function writeWasiManifest(bytes, manifest) {
    const payload = encodeWasiManifest(manifest);
    const sections = scanWasmSections(bytes);
    const kept = sections.filter((section) => {
        if (section.id !== 0)
            return true;
        try {
            const nameLen = readUleb(bytes, section.payloadStart);
            const nameEnd = nameLen.next + nameLen.value;
            if (nameEnd > section.payloadEnd)
                return true;
            return decoder.decode(bytes.subarray(nameLen.next, nameEnd)) !== WASI_MANIFEST_SECTION;
        }
        catch {
            return true;
        }
    });
    const custom = buildCustomSection(WASI_MANIFEST_SECTION, payload);
    let keptTotal = 0;
    for (const section of kept)
        keptTotal += section.rawEnd - section.rawStart;
    const out = new Uint8Array(8 + keptTotal + custom.length);
    out.set(bytes.subarray(0, 8), 0);
    let pos = 8;
    for (const section of kept) {
        out.set(bytes.subarray(section.rawStart, section.rawEnd), pos);
        pos += section.rawEnd - section.rawStart;
    }
    out.set(custom, pos);
    return out;
}
export function studioWasiManifest(meta) {
    return canonicalizeWasiManifest({
        schema: WASI_MANIFEST_SCHEMA,
        id: meta.id,
        name: meta.name || meta.id,
        version: meta.version,
        category: meta.category || "app.tool",
        runtime: meta.runtime || "wasi-preview1",
        vendor: meta.vendor || { id: "lenslite", name: "Vision Studio" },
        devices: meta.devices || [],
        provides: meta.provides && meta.provides.length ? meta.provides : ["lens.output.stdout.v1"],
        requires: meta.requires || ["lens.host.wasi-preview1.v1"],
        dependencies: meta.dependencies || [],
        ...(meta.ui ? { ui: meta.ui } : {}),
    });
}
/** Resolve every declared dependency by BLAKE3 hash and verify the bytes. */
export async function verifyWasiDependencies(manifest, readByHash) {
    const result = { ok: true, resolved: [], missing: [], mismatched: [] };
    for (const dep of manifest.dependencies || []) {
        const bytes = await readByHash(dep.blake3);
        if (!bytes) {
            result.missing.push(dep.blake3);
            result.ok = false;
            continue;
        }
        if (blake3Hex(bytes) !== dep.blake3) {
            result.mismatched.push(dep.blake3);
            result.ok = false;
            continue;
        }
        result.resolved.push(dep.blake3);
    }
    return result;
}
