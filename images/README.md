# WASI images

Built-in bootstrap WASI Preview 1 workload images live here, one immutable version per directory:

```
images/<name>/<version>/<name>.wasm
```

`npm run build` embeds the built-in `fingerprint-daemon` binary directly into the console entry so it works offline. User-published Studio images are **not** stored in Git or copied to `public/images`: bytes are kept in browser IndexedDB (`cas` object store, content-addressed by BLAKE3) and optionally replicated to the self-hosted Vision mesh gateway CAS (`gateway.mjs` on the VPS). GitHub remains an optional manual export/backup target only.

Current built-in images:

- `fingerprint-daemon/0.1.0/fingerprint-daemon.wasm` — Goodix MOC fingerprint daemon (`wasm32-wasip1`, built from `fingerprint-daemon/`).
