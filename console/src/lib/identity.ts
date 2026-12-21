/* Fixed device identity: a non-extractable ECDSA P-256 key kept in IndexedDB.
 * The private key can only be used through WebCrypto sign(); it is never
 * exported, serialized into cluster state or shared with peers. Only the
 * public point and the stable device id travel in invites and handshakes. */
import { S, save, idbGet, idbPut } from "./store";
import { generateDeviceKey, generateVapidKey, randomId, type VapidKey } from "./push";

export type DeviceIdentity = {
  id: string;
  name: string;
  pub: string;
  key: CryptoKey;
  createdAt: number;
  platform: string;
  fpUserId: string;
  fpTemplateId: string;
  fpVerifiedAt: number;
};

let identityPromise: Promise<DeviceIdentity> | null = null;
let vapidPromise: Promise<VapidKey> | null = null;

function kvGet(key: string) {
  return idbGet("device", key);
}

async function kvPut(key: string, value: any): Promise<void> {
  await idbPut("device", value, key);
}

function guessDeviceName(): string {
  const ua = navigator.userAgent || "";
  const brand = /Brave/i.test((navigator as any).brave ? "Brave" : "") ? "Brave" : /Firefox/i.test(ua) ? "Firefox" : /Edg/i.test(ua) ? "Edge" : /Chrome/i.test(ua) ? "Chrome" : /Safari/i.test(ua) ? "Safari" : "Browser";
  const os = /Mac/i.test(ua) ? "macOS" : /Win/i.test(ua) ? "Windows" : /Android/i.test(ua) ? "Android" : /Linux/i.test(ua) ? "Linux" : "device";
  return brand + " on " + os;
}

/** Load (or create once) the browser's fixed device identity. */
export function getOrCreateIdentity(): Promise<DeviceIdentity> {
  if (identityPromise) return identityPromise;
  identityPromise = (async () => {
    let rec: any = null;
    try {
      rec = await kvGet("identity");
    } catch {
      rec = null;
    }
    if (!rec || !rec.key || !rec.pub || !rec.id) {
      const fresh = await generateDeviceKey();
      rec = {
        id: randomId("dev", 9),
        name: guessDeviceName(),
        pub: fresh.publicKeyB64,
        key: fresh.privateKey,
        createdAt: Date.now(),
        platform: navigator.platform || "unknown",
      };
      try {
        await kvPut("identity", rec);
      } catch {
        /* identity still lives for this session */
      }
    }
    const identity: DeviceIdentity = {
      id: rec.id, name: rec.name, pub: rec.pub, key: rec.key, createdAt: rec.createdAt, platform: rec.platform || "unknown",
      fpUserId: rec.fpUserId || "", fpTemplateId: rec.fpTemplateId || "", fpVerifiedAt: rec.fpVerifiedAt || 0,
    };
    S.device = Object.assign({}, S.device || {}, {
      id: identity.id, name: identity.name, pub: identity.pub, createdAt: identity.createdAt, platform: identity.platform,
      fpUserId: identity.fpUserId || (S.device && S.device.fpUserId) || "",
      fpTemplateId: identity.fpTemplateId || (S.device && S.device.fpTemplateId) || "",
      fpVerifiedAt: identity.fpVerifiedAt || (S.device && S.device.fpVerifiedAt) || 0,
    });
    save();
    return identity;
  })();
  return identityPromise;
}

/** Rename this device (updates both the public record and IndexedDB). */
export async function renameDevice(name: string): Promise<void> {
  const identity = await getOrCreateIdentity();
  const clean = String(name || "").trim().slice(0, 48) || identity.name;
  identity.name = clean;
  S.device = { ...(S.device || {}), name: clean };
  try {
    const rec = (await kvGet("identity")) || {};
    await kvPut("identity", { ...rec, id: identity.id, pub: identity.pub, key: identity.key, createdAt: identity.createdAt, name: clean, platform: identity.platform, fpUserId: S.device?.fpUserId || "", fpTemplateId: S.device?.fpTemplateId || "", fpVerifiedAt: S.device?.fpVerifiedAt || 0 });
  } catch {
    /* keep in-memory rename */
  }
  save();
}

/** VAPID signing keypair owned by this browser. It only authenticates pushes
 * to *this* browser's subscription and is shared inside the user's own push
 * capabilities — it is never used as device identity. */
export function getOrCreateVapidKey(): Promise<VapidKey> {
  if (vapidPromise) return vapidPromise;
  vapidPromise = (async () => {
    let rec: any = null;
    try {
      rec = await kvGet("vapid");
    } catch {
      rec = null;
    }
    if (!rec || !rec.publicKey || !rec.privateJwk) {
      rec = await generateVapidKey();
      try {
        await kvPut("vapid", rec);
      } catch {
        /* session-only key */
      }
    }
    return { publicKey: rec.publicKey, privateJwk: rec.privateJwk };
  })();
  return vapidPromise;
}

/** Persist a fingerprint binding (userId + templateId) alongside the identity. */
export async function bindFingerprint(userId: string, templateId: string, verifiedAt = Date.now()): Promise<void> {
  const identity = await getOrCreateIdentity();
  S.device = { ...(S.device || {}), fpUserId: userId, fpTemplateId: templateId, fpVerifiedAt: verifiedAt };
  try {
    const rec = (await kvGet("identity")) || {};
    await kvPut("identity", {
      ...rec, id: identity.id, pub: identity.pub, key: identity.key, createdAt: identity.createdAt, name: identity.name,
      platform: identity.platform, fpUserId: userId, fpTemplateId: templateId, fpVerifiedAt: verifiedAt,
    });
  } catch {
    /* best effort */
  }
  save();
}
