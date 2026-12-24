# Vision

Vision is a browser-native Kubernetes-style console for Node-style and WASI workloads. It runs entirely in the browser using Web Workers and WebAssembly — no WebContainer or server-side node runtime — with a lightweight custom Studio editor and pure-JS compilers for C, C++, Rust, JavaScript/Metalscript, Java, Kotlin, Zig, WAT and AssemblyScript. Cluster state and signed WASI image bytes live in browser IndexedDB, with optional self-hosted replication through the Tor mesh BLAKE3 CAS; the Cloudflare Worker serves the console entry and hashed fixed assets on the same origin, acts as a stateless Web Push doorbell, and bridges GitHub OAuth for optional Git mirroring/export without seeing access tokens.

## Layout

| Path | Purpose |
| --- | --- |
| `worker.js` | Cloudflare Worker: console entry, `/assets/*`, bundled `/images/*`, `/api/push/*` doorbell, `/api/git/*` OAuth + Git Data API proxy, `/api/oci/*` registry proxy, `/api/egress` fetch relay |
| `console/scripts/serve.mjs` | Local dev/static server with the same `/api/oci/*` proxy and `/api/egress` relay for previewing the browser cluster |
| `wrangler.jsonc` | Worker config (`GIT_REPO`, `GIT_BRANCH` vars, assets binding) |
| `console/` | SolidJS + Kobalte/shadcn-solid + Tailwind v4 source for the console entry and lazy route chunks |
| `fingerprint-daemon/` | Rust `wasm32-wasip1` Goodix fingerprint daemon source |
| `mesh-gateway/` | Bootstrap WebSocket + Tor onion gateway for the peer-to-peer service mesh, peer chat relay, CAS and MESH wallet |
| `images/` | Built-in bootstrap WASI images (embedded at build time); user images live in IndexedDB + mesh CAS |
| `public/` | Generated Worker static assets (`index.html`, `assets/` built; `sw.js` is source) |

## Build

```bash
# optional: rebuild the WASI fingerprint daemon from Rust
npm run build:daemon

# build the console entry, hashed /assets/* chunks, and public/images, then verify
npm run build

# local Worker dev server (uses .dev.vars)
npm run dev

# deploy to Cloudflare Workers
npm run deploy
```

The generated `index.html` is a small entry that hydrates cluster state from IndexedDB before importing the app shell. Route views, the terminal/xterm bundle and the AssemblyScript Studio compiler are loaded on demand from hashed `/assets/*` chunks. `npm run build` embeds the built-in fingerprint daemon into the console; user-published WASI images stay in browser IndexedDB and the self-hosted mesh CAS instead of being copied to disk or fetched from GitHub.

Generated files (`index.html`, `_headers`, `assets/`, `sw.js`, `public/index.html`, `public/_headers`, `public/assets/`, `public/unkernel/`, `unkernel/`, `console/dist/`, `console/src/lib/fp-daemon.generated.js`, `console/src/lib/asc-bundle.generated.js`, `fingerprint-daemon/target/`, `.dev.vars`, `.wrangler/`) are gitignored.

## GitHub Pages

The public repository deploys a static build to GitHub Pages through `.github/workflows/pages.yml` at `https://sylchi.github.io/lenslite/`. The workflow builds with `VITE_BASE=/lenslite/`; `console/public/sw.js` attaches COOP/COEP headers to navigation responses so `SharedArrayBuffer` and the WASI runtime still work on Pages. GitHub Pages is static hosting only: browser-native cluster state, devices, chat, Vision data, Studio and direct Kubernetes API access work there, while the optional `/api/git/*`, `/api/oci/*`, `/api/egress` and `/api/push/*` bridges remain Cloudflare Worker endpoints.

## Vision workspace and browser data engine

The Vision home is a full-bleed interactive canvas rather than a page: a rotatable, zoomable globe with world places, trails and network arcs, a relationship graph of the active layer, and a radial orbital timeline. Use the view bar or the single prompt (`globe view`, `graph view`, `orbital timeline`, `assistant wall`, `fly to Tokyo`, `show places`, `show network`, `show google`, `fluid on`, `fluid off`, `play timeline`, `pause timeline`) to switch modes and layers. Drag the globe to rotate it, scroll to zoom, drag the graph to pan, right-click or long-press nodes/points for a radial menu, and scrub the horizontal timeline with drag, wheel/trackpad scroll or swipe. The timeline only tucks up out of the way while the prompt autocomplete deck is open.

The prompt supports keyboard autocomplete (`↑`/`↓` to browse, `Tab` to complete, `Enter` to run, `Esc` to dismiss) with command hints and real place suggestions, a mode symbol/icon per view, shortcut toggles for traffic, fluid, the assistant wall and timeline playback, status indicators, and assistant/device avatars. The appearance picker (palette button or `Ctrl/Cmd + ,`) stores the accent color and overlay opacity locally (`vision.accent`, `vision.opacity`). Backgrounds are calm particle waves by default; the optional interactive WebGL fluid layer (`fluid on`) remembers `vision.fluid` locally. The frosted Assistant Wall overlays real Vision responses plus live browser-data status cards with a focus hand-off carousel.

The globe, graph, timeline scrubber and orbital timeline are powered entirely in the browser by `console/src/lib/vision-data.js` (wrapped by `mongo-vision.js`). No local server, database process or host process is involved and the Worker has no data proxy endpoint. Local layers (events, chats, repos, orbit) are projected from the live cluster, chat, GitRepository and device state in IndexedDB; places and network layers come from a compact built-in reference set of world places and public IPv4/DNS registry hubs shipped with the console. The data provider exposes the same `fetchVisionOverview`, `fetchVisionGlobe`, `fetchVisionTimeline`, `fetchVisionGraph` and `fetchVisionPlaces` calls, and nothing is mutated. Auth/secret contents are never exposed.

## Android shell and auto-updater

The `android/` project builds a WebView shell (`dev.lenslite.app`) that loads `BuildConfig.LENSLITE_URL`, exposes native secure-identity/signing, biometric or device-credential approval, share, clipboard, SAF file save/pick and the auto-updater through `NativeBridge`. Build a debug APK offline with:

```bash
cd android && ./gradlew :app:assembleDebug --offline
```

The console checks the configured update manifest at launch (configurable in **Settings → Auto-updater** or via Android SharedPreferences) when auto-check is enabled and the check interval has elapsed. An always-visible **Download** action in the top bar and Home header checks the manifest and downloads/installs the published APK (or opens Settings when no APK URL is published). The default URL is `/updates/android.json` on the same origin; `public/updates/android.json` ships locked to the current version so a default check reports "up to date". To publish an update, deploy a manifest like:

```json
{
  "versionCode": 2,
  "versionName": "2.1.1",
  "apkUrl": "https://lenslite.kensservices.workers.dev/updates/lenslite-2.1.1.apk",
  "sha256": "<64 lowercase hex chars>",
  "notes": "What changed"
}
```

Android downloads the APK to cache, verifies SHA-256 when present, and opens the system package installer through `FileProvider` (asking for "install unknown apps" permission the first time). Browsers fetch the manifest and download the APK link instead. `versionCode` must be greater than the installed `BuildConfig.VERSION_CODE` for an update to be offered.

Host volume files stay encrypted in IndexedDB and sync automatically across online trusted devices over the mesh relay as end-to-end-encrypted manifest, request, chunk and tombstone frames; conflicts resolve by newest `updatedAt`, deletes propagate as tombstones, and sync can be toggled or triggered from Home, Volumes and Settings.

## Browser cluster add-ons and Flux GitOps

The console runs a real browser-native cluster (`S.clusterSource = "local"` by default) with a Kubernetes-compatible API server (`console/src/lib/kubeapi.js`), kubectl/terminal surface (`kube-core.js`) and reconciliation loop (`controller.js`). The add-ons below implement Kubernetes resource semantics and browser data planes; they do not execute the upstream Go/C++ server binaries in the browser.

- **Gateway API + Cilium**: `gatewayclasses`, `gateways`, `httproutes` and `grpcroutes` (`gateway.networking.k8s.io/v1`), plus `CiliumNetworkPolicy` and `CiliumEgressGatewayPolicy` (`cilium.io/v2`). The default `cilium` GatewayClass programs virtual gateway addresses and listener status; HTTP routes match hostnames/path/header rules and dispatch fetch requests through `resolveGatewayRequest`/`dispatchGatewayRequest` (with redirects and header filters). Cilium network policies are evaluated for ingress and egress using endpoint selectors, entities, CIDRs, FQDN peers and ports.
- **cert-manager**: `Issuer`, `ClusterIssuer`, `Certificate` and `CertificateRequest` (`cert-manager.io/v1`) reconcile into generated TLS secrets.
- **Rook-Ceph storage**: `CephCluster`, `CephBlockPool` and `CephFilesystem` (`ceph.rook.io/v1`) reconcile into CSI-provisioned `StorageClass` objects (`rook-ceph-block`, `rook-cephfs`) backed by IndexedDB volumes; PVCs honor the Rook `reclaimPolicy` including `Retain`.
- **FCM ingress**: `FcmIngress` (`fcm.lenslite.io/v1`) binds a Firebase project to a Gateway, verifies RS256 OIDC JWTs with WebCrypto, parses FCM HTTP v1 messages and dispatches accepted messages through the Gateway routes (also reachable from the push doorbell handler).
- **OCI images**: `oci.js` pulls real images from `docker.io`, `ghcr.io` and `quay.io` through the same-origin `/api/oci/token|manifest|blob` proxy (`registry` query parameter selects the allowlisted registry; unknown registries fail with `unsupported_registry`). Manifests and layers are digest-verified with SHA-256 before extraction.
- **Fetch egress relay**: Cilium FQDN/CIDR/egress-gateway policy is evaluated in the browser, then allowed fetches are sent through `/api/egress?url=...`. The Worker and `serve.mjs` relay allowlist methods (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`), ports (`80`, `443`, `8080`, `8443`), reject localhost/private/link-local/metadata destinations, strip sensitive request headers (including `authorization`), enforce a 2 MiB body limit, validate every redirect target and drop credentials across origins. Set `EGRESS_ALLOWED_HOSTS` (comma-separated exact hosts or `*.suffix` / `.suffix` rules) to further restrict upstream hosts in the Worker or dev server.
- **Flux CD / GitOps**: `GitRepository`, `OCIRepository`, `HelmRepository`, `HelmChart` (`source.toolkit.fluxcd.io/v1`), `Kustomization` (`kustomize.toolkit.fluxcd.io/v1`) and `HelmRelease` (`helm.toolkit.fluxcd.io/v2`). `console/src/lib/flux.js` implements browser-native reconciliation:
  - **Sources**: GitHub/GitLab archive URLs and generic `.tar.gz`/`.tgz` URLs are fetched through the egress relay, SHA-256 checksummed, gunzipped/tar-extracted and cached in memory (cold cache after a page reload triggers a refetch). `OCIRepository` pulls OCI artifacts through `/api/oci/*` and verifies manifest and layer digests. `HelmRepository` fetches `index.yaml`; `HelmChart` resolves semver ranges, verifies chart digests and caches chart files. Public repositories only: the relay strips credentials.
  - **Kustomization**: supports `resources`/`bases` recursion, `namespace`, `namePrefix`/`nameSuffix`, `commonLabels`/`commonAnnotations`, `configMapGenerator`/`secretGenerator` (with deterministic hash suffixes), strategic-merge patches, JSON6902 patches (`patches`, `patchesStrategicMerge`, `patchesJson6902`), image rewrites, `postBuild.substitute`/`substituteFrom`, `targetNamespace`, `dependsOn` (with cycle detection), `suspend` and `prune` using the object inventory. Applied manifests go through the same `applyYaml` path as the UI/API.
  - **HelmRelease**: a documented browser-native subset of Go templates is rendered (`.Values.*`, `.Release.Name/Namespace`, `.Chart.Name/Version/AppVersion`, pipelines with `default`, `quote`, `printf`, string/number helpers). Unsupported template constructs (including `if`/`range` control actions, `include`/`tpl`, `toYaml`) fail explicitly with `RenderFailed`/`unsupported_template` instead of being ignored. Releases track an inventory, support upgrades and prune removed objects.
  - **Static-host note**: the console UI and in-browser cluster state work from any static host (e.g. GitHub Pages). Features that contact external registries/repositories (OCI pulls, Git/Helm source fetches, Cilium egress) need a same-origin `/api/oci/*` and `/api/egress` endpoint supplied by the optional Worker or `serve.mjs`; without a relay those fetches fail explicitly (`FetchFailed`/network error) and never fall back to unverified data.

## Worker secrets

GitHub OAuth uses the Vision OAuth App. Register these callback URLs on the app:

- `https://lenslite.kensservices.workers.dev/api/git/oauth/callback`
- `http://127.0.0.1:8787/api/git/oauth/callback`

Then configure the Worker:

```bash
wrangler secret put GITHUB_CLIENT_ID
wrangler secret put GITHUB_CLIENT_SECRET
```

For local development put the same values in `.dev.vars` (gitignored), for example:

```dotenv
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GIT_REPO=Sylchi/lenslite
GIT_BRANCH=main
```

## Git OAuth + cookie design

1. `GET /api/git/oauth/start?return_to=/git` creates a random `state` + PKCE verifier, seals them into a short-lived `ll_git_oauth` HttpOnly cookie (AES-GCM, key derived from the OAuth client secret) and redirects to GitHub.
2. `GET /api/git/oauth/callback` verifies the state, exchanges the code + verifier for a token, reads the GitHub profile, seals the session into `ll_git_session` (HttpOnly, `Path=/api/git`, `SameSite=Lax`, `Secure` on HTTPS) and redirects back.
3. `/api/git/*` reads the sealed cookie, refreshes the token when GitHub issued a refresh token, and proxies Git operations. The token is never exposed to JavaScript and the Worker keeps no server-side session store.

Git endpoints:

- `GET /api/git/session` — connection state for the UI
- `GET /api/git/repo`, `/api/git/tree`, `/api/git/file`, `/api/git/commits`
- `POST /api/git/commit` — multi-file commit through GitHub's Git Data API (blobs → tree → commit → ref)
- `POST /api/git/repos` — create a repository for the authenticated user
- `POST /api/git/logout` / `DELETE /api/git/session` — revoke and clear the cookie
- `GET /api/git/gh/<path>` — read-only GitHub API escape hatch (`repos`, `users`, `orgs`, `user`, `rate_limit`)

`POST`/`DELETE` calls require a same-origin request. Tokens are persisted only in the browser's sealed cookie.

## WASI images

Built-in WASI modules (currently `fingerprint-daemon`) live under `images/<name>/<version>/<name>.wasm` and are embedded into the console at build time. User-published Studio images are stored as binary blobs in browser IndexedDB (the `cas` object store, keyed by BLAKE3) and optionally replicated to the self-hosted mesh gateway CAS when the Tor mesh is connected; they are never lazily downloaded from GitHub. Every module's SHA-256 and device signature is verified before a pod instantiates it.

### Entropy boundary

There is no owned entropy provider. Random bytes used by the portable msr stdlib (`console/src/lib/msr/stdlib/random.js`, `Math.random` in `libm.js`) come from the declared host capability `capabilities.entropy`, installed explicitly by `console/src/lib/host-entropy.js` from the host's `crypto.getRandomValues`. The browser app, WASI worker (`random_get`) and any future full-system VM share that same external host dependency; if the host CSPRNG is absent they fail closed (or return EIO) rather than falling back to `Math.random`, fixed seeds or a JS PRNG. This is a host-facility boundary, not a verified or owned entropy source, and guest kernels may still report weak internal entropy collection.


## Tor mesh

The Mesh view exposes each node over Tor without publishing a directory or exposing node IP addresses. The browser connects one duplex WebSocket directly to the bootstrap gateway with no separate host process.

- On connect, the node authenticates with a challenge signed by its device key. The gateway creates a per-node v3 onion service with `ADD_ONION` and routes inbound Tor HTTP requests over the WebSocket to that node.
- Inbound traffic uses `/m/<invite-token>/<namespace>/<service>/...`. The node validates the invite token locally and proxies allowed requests to its service runtime. `/m/<invite-token>/__lens/services` returns the node's visible service list.
- Outbound requests to peers use the same WebSocket. The gateway dials `.onion:80` destinations through Tor SOCKS and returns the HTTP response to the caller.
- Contact cards (`{ v, nodeId, name, onion, token, services }`) are exchanged out of band and stored in the browser. Contacts can be refreshed or dropped locally; rotating the invite token invalidates previously shared cards.
- Mesh DNS is an app-level virtual namespace, not a public ICANN TLD: `.mesh` names resolve through local contacts/aliases, in-browser runtime services/pods (`<service>.<namespace>.svc.mesh`, `<pod>.<namespace>.pod.mesh`, and legacy `*.mesh.lenslite.local`), or signed records (`<service>.<namespace>.<node>.mesh`, `<node>.node.mesh`). Records are signed by their owner key, carry sequence/validity/revocation/delegation/key-rotation rules, and are verified client-side with pinning, rollback rejection and revocation tombstones; invite tokens stay capabilities and are never published in records. The browser runtime exposes thin DoH endpoints at `/__dns/dns-query` (RFC 8484 wire GET/POST) and `/__dns/resolve` (JSON), and peers can answer `/m/<invite-token>/__lens/dns-query`. `.onion` hosts route to `tor-fetch` rather than fake A records, and clearnet resolution stays opt-in behind a separate exit-fetch role.
- Trust model: transport is never authenticated as identity. A WebSocket, Tor circuit, gateway session or relay is only a middleman that stores and forwards bytes; sender identity comes from an explicit owner public key plus a per-message signature that receivers verify directly. Local storage is an untrusted cache: stored records, endpoints and keys are re-verified (signature, expiry, rollback, rotation, revocation) before use. The network is treated as a trusted commons because nobody controls all of it: every node can act as a middleman and host/forward signed records for the peer-to-peer resource economy. Telephony requests (`vision-mesh-tel-request-v1`) and call signals (`vision-mesh-tel-signal-v1`) are transport-independent signed objects with `owner`, `issuedAt`, freshness/replay bounds and an explicit signature; the gateway keys allocations, call ownership and rate limits by the verified request owner rather than by the transport session.
- Contacts are keys with multiple endpoints, not hostnames. Fixed handles (`email`, `phone`/E.164) are stable addresses; leased handles (`ip4`, `ip6`, `onion`, `node`, `relay`) carry lease expiry and visibility (`private`, `shared`, `public`), and public/shared leased endpoints can be published so other nodes can reach and relay for them. Signed reach records at `<nodeId>.reach.mesh` (`kind:"reach"`) bind endpoints and capabilities to an owner key with sequence/validity/revocation/key-rotation rules and are verified client-side with pinning and terminal revocation tombstones; private endpoints can never be published. Signed contact cards include the owner key plus endpoints, and imports merge/dedupe handles and fall back across transports by capability, visibility, priority and lease expiry. The Contacts view displays and edits endpoints and can publish this device's signed reach record to any connected directory node.
- Federated telephony keeps mesh-native identities separate from PSTN numbering. PSTN numbers are canonical E.164 strings (`+<country><national>`) with signed records at `<digits>.tel.mesh`; operators publish signed provider records at `<provider-id>.provider.tel.mesh` and lease numbers from a pool using provider-signed allocation proofs. Clients verify provider records, allocation signatures, number prefixes, capabilities (`voice`, `sms`, `mms`, `voicemail`), expiry, key rotation and revocation locally with the same pinning/rollback/tombstone rules as mesh DNS. Mesh-native call targets use the explicit `mesh:<nodeId>` form and never fall through to PSTN. The browser telephony wrapper (`console/src/lib/mesh-telephony.js`) and pure core (`mesh-telephony-core.js`) cover numbering, signed records, call session transitions, signaling validation and budgeted per-minute/relay pricing instead of 1 MESH per symbol. A gateway node may opt into the provider role (`--tel-provider-id`, `--tel-numbers`, `--tel-prefixes`, `--tel-capabilities`) to allocate numbers, host signed records and route inbound/outbound call signaling through a pluggable PSTN adapter boundary; the included `mock` adapter is development-only and no upstream SIP/CPaaS credentials ever reach the browser or telephony records. Real carrier connectivity, WebRTC media transport/settlement, KYC, E911, STIR/SHAKEN, A2P registration, anti-spam, lawful intercept and tax obligations remain the responsibility of each gateway operator and upstream provider.
- Disconnecting closes the node's onion service. Onion keys and pinned device public keys persist in the gateway state file so the address stays stable across reconnects and gateway restarts.
- The same authenticated WebSocket carries a BLAKE3 content-addressed store (`cas-put`, `cas-get`, `cas-has`, `cas-stats`) and package registry (`pkg-publish`, `pkg-unpublish`, `pkg-list`, `pkg-get`, `pkg-buy`, `pkg-rent`, `pkg-install`, `pkg-entitlements`). Publishers upload a wasm or package blob to CAS, attach buy and per-day rent prices, and clients verify the returned bytes against the BLAKE3 digest before installing them into IndexedDB. Installed packages can be previewed in Studio and published directly from Studio's CAS panel.
- The Wallet view provides a Solana MESH time-credit wallet whose Ed25519 signing seed stays in this device's IndexedDB. MESH is time online: a 1-second device heartbeat accrues 1 MESH per millisecond, and a witnessed `claim_uptime` transaction on the MESH Solana program (`mesh-solana/programs/mesh-time`, default `25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc`) mints that credit on-chain. Every symbol transferred in chat (Unicode code points for text, bytes for attachments) costs 1 MESH paid to the serving node, and any connected mesh node can act as the witness/serving role; the witness only co-signs observed online time for the wallet bound to the authenticated device and never holds user funds. The legacy gateway USDC entry/exit wallet and its CAS/package/pod metering remain in the gateway for migration compatibility but are not presented as MESH time-credit collateral or redemption. The platform is neutral infrastructure — it does not inspect or police what users publish, buy, sell or run. Solana RPC, MESH program id, witness/provider addresses and legacy rates are configurable locally or via `LENSLITE_*` environment variables and CLI flags.

Gateway deployment (Tor control port, OpenRC unit, Caddy `/ws/mesh` route and protocol reference) is documented in [`mesh-gateway/README.md`](mesh-gateway/README.md).

## Chats, contacts and Assistant

The console opens on a customizable Home dashboard with primary navigation for Home, Chats, Contacts, Apps, Devices, Studio, Wallet and Cluster tools.

- Chats and Contacts are local-first. Conversations, messages and binary attachments live in IndexedDB; contacts combine personal address-book entries, Tor mesh peers and trusted devices; each contact can hold multiple fixed or leased endpoints with expiry, visibility and signed cards. Import from vCard/CSV/device contacts or share cards via QR, Web NFC and `#join=` links. Invites live in the navbar with QR plus NFC/deeplink actions.
- Messages to online trusted peers use a direct WebRTC data channel when available and otherwise fall back to encrypted frames relayed through the gateway. Each frame uses a fresh P-256 ECDH key with HKDF-SHA256 and AES-256-GCM (`console/src/lib/e2e.js`); the gateway only forwards ciphertext. The static E2E public key travels in contact cards (`e2ePub`).
- Privileged actions (wallet deposits/withdrawals, signing/publishing, device removal, package purchases/installs) require a shell-owned device biometric/platform-auth check, a connected fingerprint reader, or explicit device-key approval; they unlock a ten-minute privileged session on that device. Browser sessions can enroll platform biometrics (WebAuthn/Touch ID/Windows Hello/screen lock) from Devices without a Goodix reader, and the reader WASI/WebUSB UI only appears once a reader is actually connected or being enrolled.
- The Assistant is built into the browser: `console/src/lib/assistant.js` seeds one local contact, device record and permanent chat, and marks the device online because it lives in the current tab. There is no host daemon, external agent invocation, mesh relay presence, signing key or private-key file behind it.
- Assistant replies are generated locally in `console/src/lib/chat.js` by `generateAssistantReply` from the state the console has already loaded (cluster source, nodes, namespaces, deployments, pods, services, events, chats, devices/mesh, wallet and GitRepository state). Sending a message to the Assistant is delivered locally without charging MESH or contacting the gateway, and MESH transfers to the Assistant are rejected because it has no wallet.
- The Assistant does not request host actions or produce approval prompts. Browser-local actions (wallet, cluster state, signing) remain explicit UI actions gated by the console's own privileged-action checks; there is no host command channel for the Assistant to propose or execute.

## Cluster state

`cluster/` holds declarative manifests and snapshots (for example `cluster/state.yaml`) committed through the Git view. The console reconciles its local state against this repository.

## Marketplace, browser-native compute and attestation

The Exchange view includes a **Marketplace hosting** tab backed by `console/src/lib/marketplace-core.js` and the browser wrapper `console/src/lib/marketplace.js`. There is no central order book or server-held balance: signed records are exchanged peer-to-peer through the authenticated mesh transport and the gateway relay, then verified client-side with key pinning, expiry, rollback and tamper checks.

- **Tab-open earning**: opening a marketplace tab emits a heartbeat that accrues time-based credit in integer micro-units. `Date.now()` is treated as shared NTP wall time, heartbeat gaps are capped at `TAB_MAX_GAP_MS`, and suspended, background-throttled or closed tabs cannot accrue retroactive credit. Availability chains are signed, hash-linked receipts; `verifyAvailabilityChain` rejects gaps, overlaps, out-of-order records and tampering.
- **Arbitrary hardware onboarding**: browser hardware can be joined as a marketplace node with explicit capability records (device model, CPU/GPU, memory, storage, network, services). Joining is a browser-native profile plus signed record, not a claim that the browser runs a native cluster daemon.
- **WebGPU compute**: `normalizeWebGPUAdapter`, `webgpuCapabilitySummary`, `selectComputeBackend` and `planWebGPUCompute` detect and report WebGPU explicitly (`navigator.gpu.requestAdapter`) and select WebGPU only when an adapter and required limits exist. When unavailable, selection returns an explicit CPU fallback with a stated reason; no hidden GPU claim is made.
- **Attestation**: device-key self-attestation is the default. Stronger evidence kinds are explicit fields and are only accepted when the evidence matches the declared kind; challenges are signed, expiring, nonce-bound and pinned-key checked. `verifyAttestation` checks signature, challenge, expiry, nonce, tamper resistance and pinning, and returns the evidence level instead of overclaiming hardware or remote attestation.
- **Hosting**: services can be published for websites, `.mail.mesh` email mailboxes, phone number allocation, and `docdb+v1` document databases. Website requests are routed through the existing Gateway API HTTPRoute and internal backend hook, not by inventing a second ingress. Static site files resolve safely under the hosted root. Email messages are signed and relayed as records; phone allocation uses the existing mesh-telephony module; database documents are persisted in local state. These are browser-native implementations, not upstream Postgres, SMTP/IMAP, SIP or Cilium binaries.

## Cross-chain payments and HTLC swaps

The `crosschain` tab adds a non-custodial, browser-native cross-chain payment and exchange layer (`crosschain-chains.js`, `crosschain-utxo.js`, `crosschain-evm.js`, `crosschain-solana.js`, `crosschain-core.js`, `crosschain.js`). It models how different chains work without pretending the browser is a full node:

- **Chain families and addresses** (`crosschain-chains.js`): Bitcoin-family UTXO chains (`bitcoin`, `bitcoin-testnet`, `litecoin`, `dogecoin`) with Base58Check and Bech32/Bech32m SegWit addresses; EVM account chains (`ethereum`, `polygon`, `arbitrum`, `optimism`, `base`) with EIP-55 addresses and CAIP-2 identifiers; and `solana` with Ed25519/base58 accounts. Asset references use CAIP-2 style native and token identifiers, with explicit decimal/base-unit conversion.
- **Bitcoin UTXO model** (`crosschain-utxo.js`): transaction normalization/serialization, txid/wtxid, legacy and BIP-143 SegWit v0 sighashes, deterministic low-S ECDSA signing with recovery support, P2PKH/P2WPKH input signing, and HTLC scripts using a SHA-256 hashlock plus `OP_CHECKLOCKTIMEVERIFY` refund timelock. HTLC claim/refund witnesses and P2SH/P2WSH addresses are built locally.
- **Ethereum/EVM model** (`crosschain-evm.js`): RLP encoding, legacy EIP-155 and EIP-1559 typed transaction signing, transaction hashes, minimal ABI encoding, ERC-20 `transfer(address,uint256)` calldata, and HTLC lock/claim/refund contract calls. Recoverable signatures provide the sender address.
- **Solana model** (`crosschain-solana.js`): System Program transfers, SPL token transfers with associated token accounts, program instructions and PDA derivation. Solana has no native UTXO timelocks: atomic swaps require a deployed escrow program with PDA-controlled state, hashlock and expiry checks, which is documented explicitly.
- **Signed protocol records** (`crosschain-core.js`): `payment-request`, `swap-proposal`, `swap-accept`, `swap-funding`, `swap-claim` and `swap-refund` records are canonical-JSON signed objects verified client-side for shape, owner, node pinning, expiry and tamper rejection. Swaps are non-custodial HTLC-style transitions: maker funds `give`, taker funds `want`; acceptance binds the proposal digest; claims reveal a SHA-256 preimage; refunds are only valid at or after each leg's per-chain deadline. `deriveSwapState`/`verifySwapBundle` deterministically derive states from signed evidence and optional transaction-confirmation hooks.
- **Key and preimage safety**: private chain keys and swap preimages live only in the in-memory browser vault and are never serialized to IndexedDB, published to the relay or sent to peers. `crosschain.js` stores only public accounts and signed records.
- **Explicit RPC/broadcast boundary**: no chain node or public endpoint is embedded. Balance, nonce, gas estimation, UTXO, fee, blockhash, broadcast and transaction-status operations go through a caller-configured external RPC adapter (`chainRpcCall` / transport `rpc`), and actions unsupported for a chain family fail closed. On-chain settlement and transaction verification are only claimed after explicit RPC broadcast/confirmation; records without that evidence remain unconfirmed.

## Attestation and WebGPU trust boundaries

Attestation records distinguish self-signed device-key claims from explicit platform or hardware evidence; a browser cannot by itself prove a remote vendor root or TPM. WebGPU availability is probed at runtime and never inferred from user-agent strings. If WebGPU is absent or lacks required limits, the marketplace reports the reason and explicitly falls back to CPU instead of silently selecting a backend.
