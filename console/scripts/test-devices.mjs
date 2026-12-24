import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = fileURLToPath(new URL("../..", import.meta.url));
const entry = fileURLToPath(new URL("./device-tests.js", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "lenslite-device-tests-"));
const outfile = join(dir, "device-tests.mjs");

const stub = (name, contents) => ({
  name: "stub-" + name,
  setup(b) {
    b.onResolve({ filter: new RegExp("^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$") }, (args) => {
      if (name === "./wasi" && !args.importer.endsWith("/devices.js"))
        return null;
      return { path: name, namespace: "lenslite-stub-" + name };
    });
    b.onLoad({ filter: /.*/, namespace: "lenslite-stub-" + name }, () => ({ contents }));
  },
});

try {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "silent",
    plugins: [
      stub("./wasi", `
        export const wasiPods = { running: () => false, request: async () => ({ ok: false }) };
        export const fingerprintDaemonPod = () => null;
      `),
      stub("./relay", `
        export const syncRelayPeers = () => {};
        export const sendRelayPayload = async () => {};
      `),
      stub("./tor-mesh", `
        export const transferMesh = async () => { throw new Error("tor-mesh unavailable in device tests"); };
        export const refreshWallet = async () => null;
        export const syncRelayPeers = () => {};
        export const sendRelayPayload = async () => {};
        export const onMeshState = () => () => {};
        export const timeBindWallet = async () => { throw new Error("tor-mesh unavailable in device tests"); };
        export const timeWitnessInfo = async () => { throw new Error("tor-mesh unavailable in device tests"); };
        export const timeWitnessSign = async () => { throw new Error("tor-mesh unavailable in device tests"); };
        export const timePeerWallet = async () => { throw new Error("tor-mesh unavailable in device tests"); };
      `),
    ],
  });

  /* In-memory IndexedDB subset so store.js saves settle without a browser. */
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
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    isSecureContext: true,
  };
  globalThis.location = {
    origin: "https://lenslite.test",
    pathname: "/",
    search: "",
    hash: "",
    href: "https://lenslite.test/",
    toString: () => "https://lenslite.test/",
  };

  process.env.LENSLITE_ROOT = rootDir;
  await import(pathToFileURL(outfile).href);
} finally {
  await rm(dir, { recursive: true, force: true });
}
