# WASI images

Built WASI Preview 1 workload images live here, one immutable version per directory:

```
images/<name>/<version>/<name>.wasm
```

The console fetches images on demand through the Worker Git API (`/api/git/file`) and verifies their hash and signature before a pod starts. Nothing under `images/` is inlined into the single-file console bundle.

Current images:

- `fingerprint-daemon/0.1.0/fingerprint-daemon.wasm` — Goodix MOC fingerprint daemon (`wasm32-wasip1`, built from `fingerprint-daemon/`).
