/* Browser-side Web Push primitives for the LensLite device doorbell.
 *
 * Web Push is only a doorbell: a peer encrypts a tiny signal for the receiving
 * browser's push subscription (RFC 8291, aes128gcm) and POSTs it through the
 * stateless Worker forwarder. The receiver's VAPID key material and subscription
 * travel inside the (user-owned) invite / join capability; the Worker never
 * stores keys, subscriptions or cluster state and cannot read the signal.
 */
export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder();

export function toB64url(bytes: Uint8Array | ArrayBuffer): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(value: string): Uint8Array {
  const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export function randomId(prefix = "id", bytes = 12): string {
  return prefix + "_" + toB64url(randomBytes(bytes));
}

/* ============================================================
   Device identity key — non-extractable ECDSA P-256
   ============================================================ */
export type DeviceKeyPair = { privateKey: CryptoKey; publicKeyB64: string };

export async function generateDeviceKey(): Promise<DeviceKeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
  // The public half is always exportable; the private half can never leave WebCrypto.
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKeyB64: toB64url(raw) };
}

export async function importVerifyKey(publicKeyB64: string): Promise<CryptoKey> {
  const raw = fromB64url(publicKeyB64);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("invalid P-256 public key");
  return crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

export async function signWithDeviceKey(privateKey: CryptoKey, message: string | Uint8Array): Promise<string> {
  const data = typeof message === "string" ? textEncoder.encode(message) : message;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data);
  return toB64url(new Uint8Array(sig));
}

export async function verifyDeviceSignature(publicKeyB64: string, message: string | Uint8Array, signatureB64: string): Promise<boolean> {
  try {
    const key = await importVerifyKey(publicKeyB64);
    const data = typeof message === "string" ? textEncoder.encode(message) : message;
    const sig = fromB64url(signatureB64);
    if (sig.length !== 64) return false;
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, data);
  } catch {
    return false;
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ============================================================
   VAPID keypair (application server identity, shared only inside
   the user's own push capabilities)
   ============================================================ */
export type VapidKey = { publicKey: string; privateJwk: JsonWebKey };

export async function generateVapidKey(): Promise<VapidKey> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { publicKey: toB64url(publicRaw), privateJwk };
}

export async function signVapidJwt(vapid: VapidKey, endpoint: string, nowMs = Date.now()): Promise<string> {
  const aud = new URL(endpoint).origin;
  const nowSec = Math.floor(nowMs / 1000);
  const header = { typ: "JWT", alg: "ES256" };
  const claims = { aud, exp: nowSec + 12 * 3600, sub: "mailto:lenslite@localhost" };
  const unsigned = toB64url(textEncoder.encode(JSON.stringify(header))) + "." + toB64url(textEncoder.encode(JSON.stringify(claims)));
  const key = await crypto.subtle.importKey(
    "jwk",
    { ...vapid.privateJwk, kty: "EC", crv: "P-256" },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, textEncoder.encode(unsigned)));
  return unsigned + "." + toB64url(sig);
}

/* ============================================================
   RFC 8291 aes128gcm encryption (single record)
   ============================================================ */
export type PushCapability = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  vapid: VapidKey;
  expiresAt?: number | null;
};

export const MAX_PUSH_PLAINTEXT = 3600;

export async function encryptPushPayload(
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  if (!plaintext.length || plaintext.length > MAX_PUSH_PLAINTEXT) throw new Error("Push payload is outside the allowed size");
  const uaPublic = fromB64url(subscription.keys.p256dh);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("Invalid p256dh subscription key");
  const authSecret = fromB64url(subscription.keys.auth);
  if (authSecret.length !== 16) throw new Error("Invalid push auth secret");
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ephemeral = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, ephemeral.privateKey, 256));
  const sharedKey = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: authSecret,
        info: concatBytes(textEncoder.encode("WebPush: info\0"), uaPublic, asPublic),
      },
      sharedKey,
      256,
    ),
  );
  const salt = randomBytes(16);
  const ikmKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const cek = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: textEncoder.encode("Content-Encoding: aes128gcm\0") },
      ikmKey,
      128,
    ),
  );
  const nonce = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: textEncoder.encode("Content-Encoding: nonce\0") },
      ikmKey,
      96,
    ),
  );
  const recordSize = 4096;
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // RFC 8291: final record delimiter 0x02, padded with zeros to fill one record.
  const padded = new Uint8Array(plaintext.length + 1);
  padded.set(plaintext, 0);
  padded[plaintext.length] = 0x02;
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, padded));
  const header = new Uint8Array(21 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, recordSize, false);
  header[20] = 65;
  header.set(asPublic, 21);
  return concatBytes(header, ciphertext);
}

/* ============================================================
   Signal compression (deflate-raw) for compact doorbell payloads
   ============================================================ */
async function streamThrough(data: Uint8Array, transform: "deflate" | "inflate"): Promise<Uint8Array> {
  const Ctor: any = (globalThis as any).CompressionStream;
  const Dtor: any = (globalThis as any).DecompressionStream;
  const stream = transform === "deflate" ? new Ctor("deflate-raw") : new Dtor("deflate-raw");
  const writer = stream.writable.getWriter();
  void writer.write(data);
  void writer.close();
  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return concatBytes(...chunks);
}

export async function deflateB64(text: string): Promise<string> {
  return toB64url(await streamThrough(textEncoder.encode(text), "deflate"));
}

export async function inflateB64(data: string): Promise<string> {
  return textDecoder.decode(await streamThrough(fromB64url(data), "inflate"));
}

/* ============================================================
   Delivery through the stateless Worker doorbell
   ============================================================ */
export const DOORBELL_URL = "/api/push/doorbell";

export async function deliverPush(capability: PushCapability, signal: any, opts: { ttl?: number; urgency?: "very-low" | "low" | "normal" | "high" } = {}): Promise<{ ok: boolean; error?: string; bytes?: number }> {
  if (!capability || !capability.endpoint || !capability.keys || !capability.vapid) return { ok: false, error: "recipient has no push capability" };
  const envelope = { t: "lenslite", v: 1, id: randomId("push", 8), sentAt: Date.now(), signal };
  const plain = textEncoder.encode(JSON.stringify(envelope));
  if (plain.length > MAX_PUSH_PLAINTEXT) return { ok: false, error: "signal too large for one push (" + plain.length + " bytes)" };
  let encrypted: Uint8Array;
  let jwt: string;
  try {
    encrypted = await encryptPushPayload({ endpoint: capability.endpoint, keys: capability.keys }, plain);
    jwt = await signVapidJwt(capability.vapid, capability.endpoint);
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
  try {
    const res = await fetch(DOORBELL_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        endpoint: capability.endpoint,
        token: jwt,
        publicKey: capability.vapid.publicKey,
        body: toB64url(encrypted),
        ttl: opts.ttl ?? 600,
        urgency: opts.urgency ?? "normal",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) return { ok: false, error: data.error || "doorbell returned " + res.status };
    return { ok: true, bytes: encrypted.length };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/* ============================================================
   Service worker registration + push subscription
   ============================================================ */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    return reg;
  } catch {
    return null;
  }
}

export async function ensurePushSubscription(vapidPublicB64: string): Promise<{ capability: PushCapability } | { error: string }> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return { error: "This browser does not expose Web Push" };
  if (!("Notification" in window)) return { error: "This browser does not expose notifications" };
  try {
    if (Notification.permission === "default") {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") return { error: "Notification permission was not granted" };
    }
    if (Notification.permission !== "granted") return { error: "Notification permission is " + Notification.permission };
    const reg = await registerServiceWorker();
    if (!reg) return { error: "Service worker registration failed (is /sw.js reachable?)" };
    await navigator.serviceWorker.ready;
    const appServerKey = fromB64url(vapidPublicB64);
    let sub = await reg.pushManager.getSubscription();
    if (sub) {
      const existingKey = (sub.options as any).applicationServerKey;
      if (existingKey) {
        const raw = new Uint8Array(existingKey);
        const same = raw.length === appServerKey.length && raw.every((b, i) => b === appServerKey[i]);
        if (!same) {
          await sub.unsubscribe().catch(() => {});
          sub = null;
        }
      }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey as unknown as BufferSource,
      });
    }
    const json: any = sub.toJSON();
    if (!json.keys || !json.keys.p256dh || !json.keys.auth) return { error: "Push subscription did not include encryption keys" };
    return {
      capability: {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        vapid: { publicKey: vapidPublicB64, privateJwk: {} },
        expiresAt: json.expirationTime ?? null,
      },
    };
  } catch (e: any) {
    const msg = e && e.message ? e.message : String(e);
    return { error: "Push subscribe failed: " + msg };
  }
}

/* ============================================================
   Service worker push inbox (IndexedDB shared with /sw.js)
   ============================================================ */
const PUSH_DB = "lenslite-push";
const PUSH_STORE = "inbox";

function openInboxDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PUSH_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PUSH_STORE)) req.result.createObjectStore(PUSH_STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function pushInboxAll(): Promise<any[]> {
  try {
    const db = await openInboxDb();
    const list = await new Promise<any[]>((resolve, reject) => {
      const tx = db.transaction(PUSH_STORE, "readonly");
      const req = tx.objectStore(PUSH_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return list.sort((a, b) => (a.receivedAt || 0) - (b.receivedAt || 0));
  } catch {
    return [];
  }
}

export async function pushInboxDelete(id: string): Promise<void> {
  try {
    const db = await openInboxDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(PUSH_STORE, "readwrite");
      tx.objectStore(PUSH_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    /* ignore */
  }
}

export async function pushInboxClear(): Promise<void> {
  try {
    const db = await openInboxDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(PUSH_STORE, "readwrite");
      tx.objectStore(PUSH_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    /* ignore */
  }
}
