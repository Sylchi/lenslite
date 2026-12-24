/* Decoder for Kubernetes protobuf request bodies.
 *
 * Native kubectl sends create/update/delete bodies as
 * application/vnd.kubernetes.protobuf by default. The wire payload is:
 *   magic "k8s\0" + runtime.Unknown { typeMeta = 1, raw = 2, ... }
 * where `raw` is the protobuf encoding of the typed object. The schema in
 * k8s-proto-schema.ts maps protobuf field numbers back to Kubernetes JSON
 * field names so kubeApi can keep working with plain JSON objects.
 */
import { K8S_PROTO_SCHEMA } from "./k8s-proto-schema";
const MAGIC = [0x6b, 0x38, 0x73, 0x00];
const utf8 = new TextDecoder("utf-8");
function bytesToBase64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}
function readVarint(buf, pos) {
    let result = 0n;
    let shift = 0n;
    while (pos < buf.length && shift < 70n) {
        const b = buf[pos++];
        result |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0)
            return [result, pos];
        shift += 7n;
    }
    throw new Error("truncated protobuf varint");
}
function bigToNumber(v, signed, bits) {
    let x = v;
    if (signed) {
        const mod = 1n << BigInt(bits);
        if (x >= mod / 2n)
            x -= mod;
    }
    if (x <= BigInt(Number.MAX_SAFE_INTEGER) && x >= BigInt(Number.MIN_SAFE_INTEGER))
        return Number(x);
    return x.toString();
}
function readLength(buf, pos) {
    const [lenBig, next] = readVarint(buf, pos);
    const len = Number(lenBig);
    if (!Number.isFinite(len) || len < 0 || next + len > buf.length)
        throw new Error("truncated protobuf field");
    return [buf.subarray(next, next + len), next + len];
}
function skipField(buf, pos, wire) {
    if (wire === 0) {
        return readVarint(buf, pos)[1];
    }
    if (wire === 1)
        return pos + 8;
    if (wire === 2)
        return readLength(buf, pos)[1];
    if (wire === 5)
        return pos + 4;
    throw new Error("unsupported protobuf wire type " + wire);
}
function scalarFromRaw(type, wire, buf, pos) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    switch (wire) {
        case 0: {
            const [v, next] = readVarint(buf, pos);
            if (type === "bool")
                return [v !== 0n, next];
            if (type === "int64" || type === "sint64" || type === "sfixed64")
                return [bigToNumber(v, true, 64), next];
            if (type === "uint64" || type === "fixed64")
                return [bigToNumber(v, false, 64), next];
            if (type === "int32" || type === "sint32" || type === "sfixed32")
                return [bigToNumber(v, true, 32), next];
            if (type === "uint32" || type === "fixed32")
                return [bigToNumber(v, false, 32), next];
            return [bigToNumber(v, true, 64), next];
        }
        case 1: {
            if (type === "double")
                return [view.getFloat64(pos, true), pos + 8];
            const v = view.getBigUint64(pos, true);
            return [type === "fixed64" ? bigToNumber(v, false, 64) : bigToNumber(v, true, 64), pos + 8];
        }
        case 2: {
            const [sub, next] = readLength(buf, pos);
            if (type === "bytes")
                return [bytesToBase64(sub), next];
            return [utf8.decode(sub), next];
        }
        case 5: {
            if (type === "float")
                return [view.getFloat32(pos, true), pos + 4];
            const v = view.getUint32(pos, true);
            if (type === "sfixed32" || type === "int32" || type === "sint32")
                return [bigToNumber(BigInt(v), true, 32), pos + 4];
            return [v, pos + 4];
        }
        default:
            throw new Error("unsupported protobuf wire type " + wire);
    }
}
function decodeSpecial(ref, raw) {
    if (ref === "Quantity") {
        const obj = decodeMessage("Quantity", raw);
        return obj.string != null ? String(obj.string) : "";
    }
    if (ref === "IntOrString") {
        const obj = decodeMessage("IntOrString", raw);
        if (Number(obj.type) === 1)
            return obj.strVal != null ? String(obj.strVal) : "";
        return obj.intVal != null ? obj.intVal : 0;
    }
    if (ref === "Time" || ref === "MicroTime") {
        const obj = decodeMessage("Time", raw);
        if (obj.seconds == null)
            return undefined;
        const nanos = Number(obj.nanos || 0);
        return new Date(Number(obj.seconds) * 1000 + Math.floor(nanos / 1e6)).toISOString().replace(/\.000Z$/, "Z");
    }
    if (ref === "FieldsV1")
        return {};
    return decodeMessage(ref, raw);
}
function decodeValue(def, wire, buf, pos) {
    if (def.kind === "message" && def.ref) {
        if (wire !== 2)
            return [undefined, skipField(buf, pos, wire)];
        const [sub, next] = readLength(buf, pos);
        let val;
        try {
            val = decodeSpecial(def.ref, sub);
        }
        catch {
            /* best effort for newer/unknown nested fields */
            val = {};
        }
        return [val, next];
    }
    if (def.kind === "opaque") {
        if (wire !== 2)
            return [undefined, skipField(buf, pos, wire)];
        const [sub, next] = readLength(buf, pos);
        try {
            return [utf8.decode(sub), next];
        }
        catch {
            return [bytesToBase64(sub), next];
        }
    }
    return scalarFromRaw(def.type, wire, buf, pos);
}
function decodeMapEntry(def, raw) {
    const keyDef = def.key;
    const valDef = def.val;
    let key = "";
    let val = valDef?.kind === "scalar" && valDef.type === "bytes" ? "" : valDef?.kind === "scalar" && valDef.type === "string" ? "" : valDef?.kind === "message" ? null : 0;
    let valSet = false;
    let pos = 0;
    while (pos < raw.length) {
        const [tag, p1] = readVarint(raw, pos);
        const fieldNo = Number(tag >> 3n);
        const wire = Number(tag & 7n);
        pos = p1;
        if (fieldNo === 1) {
            if (typeof keyDef === "object" && keyDef) {
                const [v, next] = decodeValue(keyDef, wire, raw, pos);
                key = v ?? "";
                pos = next;
            }
            else {
                const [v, next] = scalarFromRaw("string", wire, raw, pos);
                key = v;
                pos = next;
            }
        }
        else if (fieldNo === 2 && valDef) {
            if (valDef.kind === "message" && valDef.ref && wire === 2) {
                const [sub, next] = readLength(raw, pos);
                val = decodeSpecial(valDef.ref, sub);
                valSet = true;
                pos = next;
            }
            else {
                const [v, next] = scalarFromRaw(valDef.type, wire, raw, pos);
                val = v;
                valSet = true;
                pos = next;
            }
        }
        else {
            pos = skipField(raw, pos, wire);
        }
    }
    if (!valSet && val === null)
        val = {};
    return [String(key), val];
}
export function decodeMessage(name, buf) {
    const schema = K8S_PROTO_SCHEMA[name];
    if (!schema)
        throw new Error("no protobuf schema for Kubernetes kind " + name);
    const byNum = new Map();
    for (const f of schema)
        byNum.set(f.n, f);
    const out = {};
    let pos = 0;
    while (pos < buf.length) {
        let tag;
        [tag, pos] = readVarint(buf, pos);
        const fieldNo = Number(tag >> 3n);
        const wire = Number(tag & 7n);
        const def = byNum.get(fieldNo);
        if (!def) {
            pos = skipField(buf, pos, wire);
            continue;
        }
        if (def.map) {
            if (wire !== 2) {
                pos = skipField(buf, pos, wire);
                continue;
            }
            const [sub, next] = readLength(buf, pos);
            pos = next;
            const [k, v] = decodeMapEntry(def, sub);
            if (!out[def.name] || typeof out[def.name] !== "object")
                out[def.name] = {};
            out[def.name][k] = v;
            continue;
        }
        if (def.rep) {
            const arr = Array.isArray(out[def.name]) ? out[def.name] : (out[def.name] = []);
            const packable = def.kind === "scalar" && !["string", "bytes"].includes(def.type || "");
            if (wire === 2 && packable) {
                const [sub, next] = readLength(buf, pos);
                pos = next;
                let ip = 0;
                const expectedWire = ["double", "fixed64", "sfixed64"].includes(def.type || "") ? 1 : ["float", "fixed32", "sfixed32"].includes(def.type || "") ? 5 : 0;
                while (ip < sub.length) {
                    const [v, np] = scalarFromRaw(def.type, expectedWire, sub, ip);
                    arr.push(v);
                    ip = np;
                }
            }
            else {
                const [v, next] = decodeValue(def, wire, buf, pos);
                pos = next;
                if (v !== undefined)
                    arr.push(v);
            }
            continue;
        }
        const [v, next] = decodeValue(def, wire, buf, pos);
        pos = next;
        if (v !== undefined || def.kind !== "message")
            out[def.name] = v;
    }
    return out;
}
/* Decode a full Kubernetes protobuf request body ("k8s\0" + runtime.Unknown). */
export function decodeK8sProtobuf(bytes) {
    if (bytes.length < 8)
        throw new Error("protobuf request body is too short");
    for (let i = 0; i < 4; i++) {
        if (bytes[i] !== MAGIC[i])
            throw new Error("not a Kubernetes protobuf payload (bad magic prefix)");
    }
    let pos = 4;
    let apiVersion = "";
    let kind = "";
    let raw = null;
    while (pos < bytes.length) {
        let tag;
        [tag, pos] = readVarint(bytes, pos);
        const fieldNo = Number(tag >> 3n);
        const wire = Number(tag & 7n);
        if (fieldNo === 1 && wire === 2) {
            const [tm, next] = readLength(bytes, pos);
            pos = next;
            let tp = 0;
            while (tp < tm.length) {
                let ttag;
                [ttag, tp] = readVarint(tm, tp);
                const fn = Number(ttag >> 3n);
                const fw = Number(ttag & 7n);
                if (fn === 1 && fw === 2) {
                    const [sub, np] = readLength(tm, tp);
                    apiVersion = utf8.decode(sub);
                    tp = np;
                }
                else if (fn === 2 && fw === 2) {
                    const [sub, np] = readLength(tm, tp);
                    kind = utf8.decode(sub);
                    tp = np;
                }
                else {
                    tp = skipField(tm, tp, fw);
                }
            }
        }
        else if (fieldNo === 2 && wire === 2) {
            const [sub, next] = readLength(bytes, pos);
            raw = sub;
            pos = next;
        }
        else {
            pos = skipField(bytes, pos, wire);
        }
    }
    if (!raw)
        throw new Error("Kubernetes protobuf envelope has no object payload");
    if (!kind)
        throw new Error("Kubernetes protobuf envelope has no kind");
    const obj = decodeMessage(kind, raw);
    // TypeMeta is carried by the envelope; make sure it is present in the object.
    if (apiVersion && !obj.apiVersion)
        obj.apiVersion = apiVersion;
    if (!obj.kind)
        obj.kind = kind;
    return obj;
}
