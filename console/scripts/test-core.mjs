import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const entry = fileURLToPath(new URL("./core-tests.js", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "lenslite-core-tests-"));
const outfile = join(dir, "core-tests.mjs");

/* esbuild treats `./worker.js?raw` as a regular JS import; Vite serves it as
 * a raw string. Resolve and inline those files the same way the browser build
 * does so store/kubeapi/runtime can be exercised under Node. */
const rawPlugin = {
  name: "lenslite-raw",
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, "")),
      namespace: "lenslite-raw",
    }));
    b.onLoad({ filter: /.*/, namespace: "lenslite-raw" }, async (args) => ({
      contents: "export default " + JSON.stringify(readFileSync(args.path, "utf8")) + ";",
      loader: "js",
    }));
  },
};

/* Minimal browser globals + in-memory IndexedDB subset so the Solid store and
 * transport modules can be imported under Node. */
const dbStores = new Map();
const fakeDb = {
  objectStoreNames: { contains: (name) => dbStores.has(String(name)) },
  createObjectStore(name) {
    if (!dbStores.has(String(name)))
      dbStores.set(String(name), new Map());
    return {};
  },
  transaction(name) {
    let map = dbStores.get(String(name));
    if (!map) {
      map = new Map();
      dbStores.set(String(name), map);
    }
    const tx = {};
    const settle = (req, result) => {
      req.result = result;
      queueMicrotask(() => {
        try {
          req.onsuccess?.({ target: req });
        }
        finally {
          tx.oncomplete?.({ target: tx });
        }
      });
    };
    tx.objectStore = () => ({
      get(key) {
        const req = {};
        settle(req, map.get(key));
        return req;
      },
      put(value, key) {
        const k = key == null ? value?.id : key;
        map.set(k, value);
        const req = {};
        settle(req, k);
        return req;
      },
      delete(key) {
        map.delete(key);
        const req = {};
        settle(req, undefined);
        return req;
      },
      clear() {
        map.clear();
        const req = {};
        settle(req, undefined);
        return req;
      },
      getAll() {
        const req = {};
        settle(req, Array.from(map.values()));
        return req;
      },
    });
    return tx;
  },
};
globalThis.indexedDB = {
  open() {
    const req = {};
    queueMicrotask(() => {
      req.result = fakeDb;
      try {
        req.onupgradeneeded?.({ target: req });
      }
      finally {
        req.onsuccess?.({ target: req });
      }
    });
    return req;
  },
};
if (typeof globalThis.localStorage === "undefined") {
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
}
if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    isSecureContext: true,
  };
}
if (typeof globalThis.location === "undefined") {
  globalThis.location = {
    origin: "https://lenslite.test",
    pathname: "/",
    search: "",
    hash: "",
    href: "https://lenslite.test/",
    toString: () => "https://lenslite.test/",
  };
}

try {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "silent",
    plugins: [rawPlugin],
  });
  process.env.LENSLITE_ROOT = root;
  await import(pathToFileURL(outfile).href);
} finally {
  await rm(dir, { recursive: true, force: true });
}
