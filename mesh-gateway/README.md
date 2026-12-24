# Vision mesh gateway

`gateway.mjs` is a dependency-free Node.js service that gives each connected browser node a Tor v3 onion service and relays HTTP traffic over the node's single duplex WebSocket. It is the bootstrap point for the mesh; peers and services are not published anywhere.

## Public-internet invariant

The gateway runs on the public internet as an untrusted, stateless relay/cache:

- **No private keys and no persisted trusted state.** The gateway writes no state file, CAS directory or ledger to disk. `--state` is accepted only for old service-unit compatibility and is ignored. Tor onion keys are generated and discarded inside Tor (`ADD_ONION ... Flags=DiscardPK`), time-witness keys are generated per WebSocket session, and an enabled telephony provider key is generated per process.
- **Fresh ephemeral onion per session.** Reconnecting or replacing a session gets a new random `.onion`; the previous service is removed with `DEL_ONION`. Device identity remains the challenge-authenticated pinned `pub` key, not a stored onion address.
- **Self-verifying records.** Signed DNS, reach, marketplace, exchange, cross-chain, wallet and telephony objects are verified by clients (signatures, expiry, rollback, rotation and revocation). The gateway only bounds shape/size/rate, checks signatures where needed to stop trivial overwrite/rollback, and stores/forwards records in memory.
- **Bounded work and resource conservation.** Memory caches have global and per-owner record/byte quotas, CAS blobs and package/license/ledger/wallet/telephony/peer-mailbox state are capped, Tor fetch and inbound HTTP/WebSocket connections have body/header/frame/buffer/concurrency/idle/rate limits, and protocol operations are rate limited. A node cannot consume more storage, verification work or relay work than its bounded contribution/quotas allow.
- **Client-side trust boundary.** Transport sessions and the gateway are never identity or authority. Clients re-verify every record and hold their own keys and local state in the browser.

## Requirements

- Node.js 20 or newer
- Tor with a control port and cookie authentication
- A TLS reverse proxy in front of the WebSocket port so browser pages served over HTTPS can open `wss://.../ws/mesh`

Tor configuration (`/etc/tor/torrc`):

```
SocksPort 127.0.0.1:9050
ControlPort 127.0.0.1:9051
CookieAuthentication 1
```

The gateway reads the cookie at `/var/lib/tor/control_auth_cookie` by default.

## Run

Run `gateway.mjs` together with its sibling `blake3.mjs` module (for example in `/opt/lenslite-mesh`); `gateway.mjs` imports it for CAS digest verification. No writable state directory or disk CAS is needed; all runtime state is in memory and is discarded when the process exits.

```bash
node gateway.mjs \
  --ws-port 9101 \
  --control-port 9051 \
  --socks-port 9050 \
  --cookie /var/lib/tor/control_auth_cookie \
  --solana-rpc https://api.devnet.solana.com \
  --solana-usdc-mint 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU \
  --solana-treasury <treasury-solana-address> \
  --mesh-provider <serving-node-solana-address> \
  --admin-token <operator-secret>
```

The same settings are available as `LENSLITE_SOLANA_RPC`, `LENSLITE_SOLANA_USDC_MINT`, `LENSLITE_SOLANA_TREASURY`, `LENSLITE_MESH_PROGRAM_ID`, `LENSLITE_MESH_PROVIDER`, `LENSLITE_MESH_PER_USDC`, `LENSLITE_CAS_STORE_PER_MB`, `LENSLITE_CAS_FETCH_PER_MB`, `LENSLITE_POD_PER_HOUR`, `LENSLITE_PLATFORM_FEE_BPS`, `LENSLITE_WITHDRAW_FEE_BPS`, `LENSLITE_MIN_DEPOSIT_USDC`, `LENSLITE_MIN_WITHDRAW_MESH`, `LENSLITE_ADMIN_TOKEN`, `LENSLITE_TEL_PROVIDER_ID`, `LENSLITE_TEL_NUMBERS`, `LENSLITE_TEL_PREFIXES`, `LENSLITE_TEL_CAPABILITIES`, `LENSLITE_TEL_ALLOCATION_DAYS` and `LENSLITE_TEL_PSTN_ADAPTER`.

`GET /healthz` returns `{"ok":true,"service":"lenslite-mesh-gateway","nodes":N}`. The gateway holds only bounded in-memory runtime state: connected node sessions and pins for the active process, bounded in-memory CAS blobs, packages, licenses, receipts, legacy wallet accounts/ledger entries, deposit intents, used Solana signatures, withdrawal queue and pod leases, signed DNS/reach/marketplace/exchange/cross-chain/telephony records/revocations, ephemeral telephony allocations, and bounded peer mailboxes. Nothing is written to disk (the configured cookie is read-only), `--state` is ignored, and all caches/keys are discarded on exit.

## Mesh economy (MESH time credit)

MESH is time online. A Solana wallet earns MESH for witnessed online milliseconds and spends MESH per symbol transferred to the node that serves the transfer. The gateway is neutral infrastructure: it does not inspect or police what users publish, buy, sell or run, and any mesh node can perform the witness, relay, rendezvous, CAS, mailbox or serving roles.

- The on-chain MESH program (`mesh-solana/programs/mesh-time`) mints MESH only through `claim_uptime` transactions that include peer witness signers. Each claim is capped by elapsed wall-clock time and the program maximum; there is no admin mint. Default planned economics are `1 MESH` per online millisecond and `1 MESH` per symbol transferred (6 decimals, `micros_per_ms = 1_000_000`, `micros_per_symbol = 1_000_000`).
- Transfer fees are paid from the sender directly to the serving node's Solana address with `pay_symbols`. A connected node advertises its serving fee address through `time-witness-info` (`provider`), configurable with `--mesh-provider` / `LENSLITE_MESH_PROVIDER`; when unset the node advertises its witness key.
- The time-witness role generates one ephemeral Ed25519 witness key in memory per WebSocket session (zero-lamport signer); it is discarded when the session ends and changes on reconnect. A device binds its Solana wallet to its authenticated session `nodeId` with `time-bind`; the binding cannot be changed while that session lives and is re-established on reconnect. The witness parses the single `claim_uptime` message and signs only when the claim wallet matches the bound wallet, the witness is listed as a signer, the claimed duration fits the program maximum, and the claimed duration does not exceed the online time observed on that WebSocket. Signing is rate limited (120/min) and signatures are cached per message digest in a capped per-session map; cumulative signed claims are bounded by observed online time.
- The legacy USDC-denominated off-chain gateway wallet (deposit quote verification, operator-settled withdrawal queue, CAS/package/pod metering) remains in the gateway for migration compatibility. It is not presented as MESH time-credit collateral or redemption while the USDC relationship is undecided.

- Wallet identity is device-bound. The address is `"mesh" + base58(BLAKE3("lenslite-wallet-v1:" + pub))` derived from the ECDSA P-256 public key already authenticated by the mesh challenge; there is no separate seed phrase or wallet key. All requests ride the same device-key-authenticated WebSocket.
- Amounts are integer micro-MESH with 6 decimals (`1 MESH = 1_000_000`). The default rate is `1 USDC = 100 MESH` (`--mesh-per-usdc`).
- USDC enters once through a Solana SPL transfer to the configured treasury with a quote memo. Credits are non-refundable and are spent on infrastructure or other users' prices. Exit is an operator-settled withdrawal queue that debits MESH immediately and pays USDC from the treasury; the gateway never holds a hot wallet key.
- Default neutral pricing: CAS store `0.01 MESH/MB` (new blobs only), CAS fetch `0.001 MESH/MB` (every network read and package install), pod runtime `0.01 MESH/hour`, package settlement platform fee `1000 bps` (10%), withdrawal fee `0 bps`, minimum deposit `1 USDC`, minimum withdrawal `1 MESH`. Fees are CLI/env configurable; set a fee to `0` to disable that charge.
- Solana deposits are verified with `getTransaction` (`jsonParsed`): transaction success, required quote memo, treasury USDC token delta at least the quoted amount, and a Solana signature that has never been credited before. Quotes expire after one hour and are bound to the authenticated node.
- The browser auto-leases running pods hourly through `wallet-pod-lease`; pods stop when the lease cannot be renewed and the wallet lacks MESH (`InsufficientFunds`). Pod metering follows the explicit lease state; when the gateway is offline or `--pod-per-hour 0`, pods run local-only.

OpenRC unit (`/etc/init.d/lenslite-mesh`):

```sh
#!/sbin/openrc-run
name="lenslite-mesh"
description="Vision Tor mesh bootstrap gateway"
command="/usr/bin/node"
command_args="/opt/lenslite-mesh/gateway.mjs --ws-port 9101 --control-port 9051 --socks-port 9050 --cookie /var/lib/tor/control_auth_cookie"
directory="/opt/lenslite-mesh"
command_background="yes"
supervisor="supervise-daemon"
respawn_delay=5
respawn_max=0
pidfile="/run/lenslite-mesh.pid"
output_log="/opt/lenslite-mesh/gateway.log"
error_log="/opt/lenslite-mesh/gateway.log"
depend() {
    need net
    after tor
}
```

Caddy route for a `:8443` site:

```
handle /ws/mesh* {
    reverse_proxy 127.0.0.1:9101
}
```

Point the console at `wss://<gateway-host>/ws/mesh` in the Mesh view. The gateway port is bound to `127.0.0.1` by default and should only be reached through the TLS proxy.

## Protocol

All WebSocket messages are JSON text frames.

1. Node sends `{"type":"hello","nodeId","name","pub","version":2}`. `pub` is the raw P-256 device public key encoded as base64url.
2. Gateway replies `{"type":"challenge","id":"<nonce>","nonce":"<nonce>"}`.
3. Node signs `lenslite-mesh-auth:<nonce>` with its non-extractable device key and sends `{"type":"auth","id":"<nonce>","sig":"<base64url>"}`.
4. Gateway verifies the signature against the pinned key (or pins it on first registration), creates the onion service and replies `{"type":"welcome","nodeId","onion","serviceId","protocol":2}`.
5. Inbound onion HTTP requests are sent to the node as `{"type":"inbound-request","id","method","path","headers","body"}` and answered with `{"type":"inbound-response","id","status","headers","body"}`. Bodies are base64.
6. Node outbound fetches are sent as `{"type":"tor-fetch","id","host","port","method","path","headers","body"}` and answered with `{"type":"tor-fetch-response","id","ok","status","headers","body"}` or `{"type":"tor-fetch-response","id","ok":false,"error"}`. Only v3 `.onion` hosts are dialed.
7. `ping` / `pong` keep the connection alive. A new `hello` for an already-connected node replaces the previous session under a per-node lock.
8. Content-addressed blobs and packages use BLAKE3 (64-char lowercase hex) over the same authenticated socket. Every paid operation checks the caller's MESH balance and records wallet ledger entries:
   - `{"type":"cas-put","id","data","digest?"}` stores a base64 blob (≤4 MB), verifies the BLAKE3 digest when supplied, charges the new-blob storage fee once, and answers `{"type":"cas-put-response","id","ok","digest","size","existed","feeMicros"}`. Re-uploading an existing digest has `existed:true` and `feeMicros:0`.
   - `{"type":"cas-get","id","digest"}` charges the fetch fee and returns verified base64 bytes with `feeMicros` in `cas-get-response`; `cas-has` checks up to 256 digests; `cas-stats` reports blob/byte/package/license/receipt counts.
   - `pkg-publish` registers `{name, version, digest, language, kind, description, entry, license, price:{buy,rentPerDay}}` for an uploaded blob; `pkg-unpublish`, `pkg-list`, `pkg-get` browse the catalog.
   - `pkg-buy` charges the buyer, credits the seller net of `platformFeeBps`, and grants a perpetual entitlement (idempotent on repeat). `pkg-rent` does the same settlement and grants or renews a time-limited entitlement for `days`. Receipts include `feeMicros`, `netMicros` and `txId`. `pkg-install` verifies the blob digest, requires a purchase/active rental unless both prices are zero, charges the fetch fee, and returns the verified bytes; `pkg-entitlements` lists the calling node's licenses.
9. Peer relay and presence (used by browser chats and the headless Assistant; frames are end-to-end encrypted envelopes that the gateway only forwards):
   - `hello` accepts optional `kind` (`browser`, `agent`, ...) and `capabilities` array.
   - `peer-presence-sub {nodeIds}` returns `peer-presence-sub-response {ok, presence:[{nodeId, online, name, kind, capabilities}]}` and subscribes the connection to later `peer-presence` changes (up to 512 subscribed ids per node).
   - `peer-send {to, frame}` queues/delivers `{v:1,e2e:<envelope>}` to the target as a `peer-frame {from, frame}` and replies `{type:"peer-send-response", id, ok, delivered}`. Offline peers keep a bounded in-memory TTL mailbox (10 minutes, max 64 frames / 128 KB bytes per target, max 512 target mailboxes) that flushes on reconnect; peer requests are rate limited.
   - `peer-presence` notifications fire when watched peers connect, disconnect, or retire.
10. Time-credit witness messages (generic node role):
   - `time-bind {solPub}` pins the authenticated device node to a Solana wallet address for this session and returns `{ok, solPub, witness}`; rebinding to another wallet is rejected.
   - `time-witness-info` returns `{ok, role:"time-witness", pubkey, provider, programId, microsPerMs, microsPerSymbol, maxClaimMs, minWitnesses, bound}` with the session-ephemeral witness key.
   - `time-witness-sign {message}` accepts a base64 legacy Solana transaction message containing a single `claim_uptime` instruction, verifies the bound user signer, witness signer/account and observed-time caps, and returns `{ok, signature, pubkey, claimedMs, observedMs, reused?}`. The witness key signs only claim messages, never holds funds, and is discarded with the session.
11. Signed mesh DNS directory messages (optional generic node role; any node may host it, clients always verify signatures, pins, expiry, rollback, delegation and revocation locally):
   - `dns-publish {record}` validates the bounded signed record, verifies the owner signature (and key-rotation proof when the owner changes), rejects conflicting same-sequence writes and sequence rollback, and stores the latest record in a bounded in-memory cache. Revocations are terminal and newer records cannot revive a revoked name. Returns `{ok, name, seq, already}`.
   - `dns-query {name, limit?}` returns `{ok, name, records, authoritative:false, limit}` with the latest signed record (including signed revocations so clients can evict caches); it is not a central root or authority.
   - Storage is ephemeral and bounded per owner and globally (record size 8 KB, max 2000 records / 4 MB, per-owner 32 records / 128 KB, publish/query rate limits); clients pin and verify records themselves.
12. Signed reach / overlay endpoint directory messages (optional generic node role; any node may host and forward it, clients verify records locally):
   - `reach-publish {record}` validates a bounded signed reach record at `<nodeId>.reach.mesh` (`kind:"reach"`), verifies the owner signature over `vision-mesh-reach-v1`, rejects private endpoints, expired/overlong records, conflicting same-sequence writes, sequence rollback, owner changes without a `vision-mesh-reach-rotate-v1` proof from the previous owner, and revival of a revoked name. It stores the latest record in a bounded in-memory cache. Transport session identity is never used as authority: any node may relay a record signed by someone else. Returns `{ok, name, seq, already}`.
   - `reach-query {nodeId | name, limit?}` returns `{ok, name, records, authoritative:false, limit}` with the latest signed record (including signed revocations so clients can evict caches and keep terminal tombstones). It is not a central directory authority; clients pin owner keys and choose endpoints by reach, transport, capability, priority and lease expiry.
   - Storage is ephemeral and bounded per owner and globally (max 4000 records / 8 MB, per-owner 16 records / 256 KB, publish/query rate limits); clients pin and verify records themselves.
13. Federated telephony provider / number directory messages (optional generic role; any node may host it and clients verify records locally):
   - A provider node is enabled with `--tel-provider-id <id> --tel-numbers +1555...,... --tel-prefixes +1555,... --tel-capabilities voice,sms,voicemail` (or `LENSLITE_TEL_*`). It generates an ephemeral ECDSA P-256 provider key in memory per process (never written to disk) and auto-publishes a signed provider record `<provider-id>.provider.tel.mesh` covering its number prefixes and capabilities. On restart a fresh key/record is generated; clients verify signatures and pin/rotate records, and upstream carrier credentials are never stored in records or exposed to browsers.
   - Telephony requests carry `owner` (device public key), `issuedAt` and `signature` over canonical JSON with the `vision-mesh-tel-request-v1` prefix. The gateway verifies that signature directly, rejects stale/future/replayed requests, and keys allocations, call ownership and rate limits by the verified `owner`; the WebSocket session is only a relay and cannot impersonate another owner. The gateway still uses the session `nodeId` only as a delivery route for peer frames and offline mailboxes.
   - `tel-info` returns `{ok, role:"telephony-provider", providerId, pubkey, prefixes, capabilities, poolSize, available, allocationDays, providerRecord}`.
   - `tel-allocate {number?, capabilities?}` leases a pool number to the verified request owner and returns a provider-signed allocation proof `{number, nodeId, owner, providerId, providerKey, capabilities, issuedAt, expiresAt, signature}` plus the provider record. Allocation is idempotent per owner; `tel-release` returns the number to the pool for that owner only.
   - `tel-publish {record}` accepts bounded signed provider or number records, verifies the owner signature (and key-rotation proof when the owner changes), validates allocation proof signatures/owner/number/provider/capabilities/expiry, provider prefix coverage and stored allocations for its own pool, rejects conflicting same-sequence writes and rollback, and treats revocation as terminal. `tel-query {number | providerId | name, limit?}` returns signed records (including revocations) for client-side verification.
   - Call signaling: `tel-call-start {callId, providerId?, from?, to, sdp}` hands an outbound PSTN call to the configured pluggable adapter boundary; `tel-call-signal {callId, signal, sdp?, candidate?, reason?}` carries `answer`, `reject`, `hangup`, `cancel`, `hold`, `resume`, `ice`, `renegotiate` or `error` transitions with strict state validation. The included `--tel-pstn-adapter mock` adapter is development-only and can inject simulated inbound calls with `tel-mock-incoming {callId?, from, to, sdp?}`; an inbound call is resolved through the signed number record's route and delivered as a signed telephony `peer-frame` (`kind:"tel"`, `type:"offer"`, `owner`, `issuedAt`, `signature` over `vision-mesh-tel-signal-v1`) to the owning node, or queued in the offline peer mailbox; browsers verify the owner signature and never trust the transport `from` field as identity. Real SIP/CPaaS trunk integration, media transport, KYC/E911/STIR-SHAKEN/A2P/anti-spam/lawful-intercept/tax duties belong to the gateway operator and upstream provider.
   - Call state is bounded in memory and ended calls are retained briefly to reject late signaling; number allocations, signed records, replay cache and calls are ephemeral, bounded in-memory state only and are discarded on restart. Telephony requests are replay-checked, size/rate limited and keyed by verified request owner. Voice pricing is intentionally budgeted per-minute/relay in the browser core rather than 1 MESH per symbol.

14. Legacy wallet and economy messages:
   - `wallet-get` returns the calling node's `{nodeId, address, pub, balanceMicros, lifetimeInMicros, lifetimeOutMicros}`, pricing/deposit/withdraw config, ledger (`transactions`), open deposit `intents` and recent `withdrawals`.
   - `wallet-deposit-intent {usdcMicros | amountUsdc}` returns a quote with unique `memo: "lenslite:deposit:<reference>"`, treasury address, USDC mint, rate and MESH credit. `wallet-deposit-verify {quoteId, signature}` resolves the Solana transaction through the RPC, validates memo and treasury USDC delta, guards against replay/other-node claims, credits MESH, and records a `deposit-usdc` ledger entry.
   - `wallet-withdraw {address, meshMicros | amountMesh, note?}` debits MESH, computes the withdrawal fee and USDC conversion, queues an operator-settled withdrawal, and records a `withdraw` ledger entry.
   - `wallet-admin-withdrawals {adminToken, status?}` lists the settlement queue; `wallet-admin-settle {adminToken, withdrawalId, txSignature}` marks it `paid` with the Solana payout signature (idempotent). Admin calls fail when `--admin-token` is not configured.
   - `wallet-pod-lease {podId, hours}` prepays hourly runtime from MESH and extends the node's lease; `wallet-pod-lease-get {podId}` returns `{lease, active}` for client gating.

On disconnect the gateway removes the onion service with `DEL_ONION` and fails pending inbound requests with HTTP 502. A node with no WebSocket activity for 90 seconds is closed and retired; idle WebSockets and abandoned handshakes are also timed out, and connections accept only bounded message/byte rates. Because onion keys use `Flags=DiscardPK`, reconnecting creates a fresh ephemeral `.onion` address while the challenge still verifies the same pinned device `pub` key for that session. The gateway writes nothing to disk: CAS blobs, packages, licenses, receipts, wallet ledger entries, signed records, mailboxes and session/binding state live only in bounded memory and are lost on disconnect or restart.

## Test

`node mesh-gateway/test.mjs` (or `npm run test:mesh`) starts a fake Tor control port, SOCKS5 proxy and mock Solana JSON-RPC server, runs the gateway locally, and checks challenge-response authentication, fresh ephemeral onion per session with `Flags=DiscardPK` and `DEL_ONION` cleanup, no state/CAS files written, inbound routing, outbound `tor-fetch` (including chunked responses and response-header/request-body bounds), CAS upload/download/verification, package publish/buy/rent/install/entitlements, USDC deposit verification/replay/short-payment/memo checks, wallet balances/ledger, CAS store/fetch fees, author payout/platform fee settlement, withdrawal queue/admin settlement, pod lease billing, insufficient-balance gating, time-witness binding/info/signature/observed-time/replay checks, signed DNS publish/query/rotation/revocation with in-memory bounded caches, signed reach publish/query/rotation/revocation and middleman-relayed records, signed telephony request/replay checks, telephony provider allocation/number record publish/query/rollback/revocation checks, mock PSTN inbound/outbound call signaling with provider-signed peer frames, validation errors, and the peer relay/presence/mailbox protocol.
