# LensLite

LensLite is a browser-native Kubernetes-style console that runs the cluster in your browser and stores its state in this repository. The Cloudflare Worker serves the single-file console, acts as a stateless Web Push doorbell, and bridges GitHub OAuth so the browser can read and commit Git state without seeing access tokens.

## Layout

| Path | Purpose |
| --- | --- |
| `worker.js` | Cloudflare Worker: static assets with COOP/COEP, `/api/push/*` doorbell, `/api/git/*` OAuth + Git Data API proxy |
| `wrangler.jsonc` | Worker config (`GIT_REPO`, `GIT_BRANCH` vars, assets binding) |
| `console/` | SolidJS + Kobalte/shadcn-solid + Tailwind v4 source for the single-file console |
| `fingerprint-daemon/` | Rust `wasm32-wasip1` Goodix fingerprint daemon source |
| `images/` | Built WASI images committed to Git and pulled on demand |
| `public/` | Generated console assets served by the Worker (`index.html` is built, `sw.js` is source) |

## Build

```bash
# optional: rebuild the WASI fingerprint daemon from Rust
npm run build:daemon

# bundle the console into public/index.html (single file) and verify it
npm run build

# local Worker dev server (uses .dev.vars)
npm run dev

# deploy to Cloudflare Workers
npm run deploy
```

Generated files (`index.html`, `public/index.html`, `public/_headers`, `console/dist/`, `console/src/lib/fp-daemon.generated.ts`, `fingerprint-daemon/target/`, `.dev.vars`, `.wrangler/`) are gitignored.

## Worker secrets

GitHub OAuth uses the LensLite OAuth App. Register these callback URLs on the app:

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

## WASI images in Git

Built WASI modules live under `images/<name>/<version>/<name>.wasm` in this repository. The console pulls them lazily through `/api/git/file` and verifies their SHA-256 and device signatures before a pod instantiates them, so adding workloads does not grow the single-file HTML bundle.

## Cluster state

`cluster/` holds declarative manifests and snapshots (for example `cluster/state.yaml`) committed through the Git view. The console reconciles its browser state against this repository.
