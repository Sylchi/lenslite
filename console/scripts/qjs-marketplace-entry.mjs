import "./qjs-marketplace-shims.js";
import * as std from "std";
import { runMarketplaceTests } from "./marketplace-tests.js";

function fmt(value) {
    try {
        if (typeof value === "string") return JSON.stringify(value);
        if (value instanceof Uint8Array) return "Uint8Array(" + value.length + ")";
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}

function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (a instanceof Uint8Array || b instanceof Uint8Array) {
        if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
    }
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
        return true;
    }
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    return true;
}

function fail(message) {
    throw new Error(message);
}

const assert = {
    equal(actual, expected, message) {
        if (actual !== expected) fail((message ? message + ": " : "") + "expected " + fmt(expected) + " but got " + fmt(actual));
    },
    deepEqual(actual, expected, message) {
        if (!deepEqual(actual, expected)) fail((message ? message + ": " : "") + "expected " + fmt(expected) + " but got " + fmt(actual));
    },
    notEqual(actual, expected, message) {
        if (deepEqual(actual, expected)) fail((message ? message + ": " : "") + "expected " + fmt(actual) + " to differ from " + fmt(expected));
    },
    ok(value, message) {
        if (!value) fail(message || "expected truthy value, got " + fmt(value));
    },
    match(value, pattern, message) {
        const text = String(value);
        if (pattern instanceof RegExp) {
            if (!pattern.test(text)) fail((message ? message + ": " : "") + "expected " + fmt(text.slice(0, 300)) + " to match " + String(pattern));
        }
        else if (!text.includes(String(pattern))) {
            fail((message ? message + ": " : "") + "expected " + fmt(text.slice(0, 300)) + " to include " + fmt(pattern));
        }
    },
    throws(fn, expected, message) {
        let thrown = null;
        try { fn(); } catch (e) { thrown = e; }
        if (!thrown) fail(message || "expected function to throw");
        checkThrown(thrown, expected);
        return thrown;
    },
    async rejects(fn, expected, message) {
        let thrown = null;
        try { await fn(); } catch (e) { thrown = e; }
        if (!thrown) fail(message || "expected promise to reject");
        checkThrown(thrown, expected);
        return thrown;
    },
};
function checkThrown(thrown, expected) {
    const msg = thrown && thrown.message ? thrown.message : String(thrown);
    if (expected instanceof RegExp) {
        if (!expected.test(msg)) fail("rejection " + fmt(msg) + " did not match " + String(expected));
    }
    else if (typeof expected === "string") {
        if (!msg.includes(expected)) fail("rejection " + fmt(msg) + " did not include " + fmt(expected));
    }
    else if (typeof expected === "function") {
        if (!expected(thrown)) fail("rejection " + fmt(msg) + " failed matcher");
    }
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log("PASS  " + name);
    }
    catch (error) {
        failed += 1;
        console.log("FAIL  " + name + "\n      " + (error && error.message ? error.message + "\n" + (error.stack || "") : String(error)));
    }
}
const root = std.getenv("LENSLITE_ROOT") || "/home/ken/test";
function readSource(rel) {
    const text = std.loadFile(root + "/" + rel);
    if (text == null) throw new Error("cannot read " + rel);
    return text;
}

await runMarketplaceTests({ test, assert, readSource });
console.log("\n" + passed + "/" + (passed + failed) + " QuickJS marketplace checks passed");
if (failed) std.exit(1);
