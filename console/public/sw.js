/* Vision service worker: a push inbox and doorbell. Push payloads are
 * encrypted by the sender with this browser's subscription keys; the worker
 * only stores them in the origin's IndexedDB until the console picks them up,
 * and shows a notification when the tab is closed/backgrounded. */
const PUSH_DB = "lenslite-push";
const PUSH_STORE = "inbox";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/* Static hosts such as GitHub Pages cannot send custom response headers.
 * Navigation responses pass through this worker with COOP/COEP attached so
 * SharedArrayBuffer and WASI threads become available after one reload. */
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.mode !== "navigate")
    return;
  event.respondWith(
    fetch(req).then((res) => {
      if (!res || res.type === "opaque" || res.status === 0)
        return res;
      const headers = new Headers(res.headers);
      headers.set("Cross-Origin-Opener-Policy", "same-origin");
      headers.set("Cross-Origin-Embedder-Policy", "require-corp");
      headers.set("Cross-Origin-Resource-Policy", "cross-origin");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }),
  );
});

function openPushDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PUSH_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PUSH_STORE)) {
        req.result.createObjectStore(PUSH_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function storeInInbox(entry) {
  try {
    const db = await openPushDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PUSH_STORE, "readwrite");
      tx.objectStore(PUSH_STORE).put(entry);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  } catch {
    /* notification still wakes the page */
  }
}

async function tellClients(payload) {
  try {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) client.postMessage({ type: "lenslite-push", payload });
  } catch {
    /* ignore */
  }
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const signal = payload && payload.signal ? payload.signal : null;
  const kind = (signal && signal.kind) || payload.kind || "signal";
  const sender = (signal && signal.from && signal.from.name) || payload.name || "A device";
  const title = (signal && signal.title) || "Vision device doorbell";
  const body =
    (signal && signal.body) ||
    (kind === "join"
      ? sender + " is asking to join your cluster. Open Vision to approve the mutual challenge."
      : kind === "accept"
        ? sender + " accepted your invite. Open Vision to finish the direct connection."
        : kind === "wake"
          ? sender + " is trying to reach your cluster."
          : sender + " rang the doorbell.");
  const entry = {
    id: String(payload.id || (signal && signal.id) || Date.now() + "-" + Math.random().toString(36).slice(2)),
    receivedAt: Date.now(),
    kind,
    from: sender,
    payload,
  };
  event.waitUntil(
    Promise.all([
      storeInInbox(entry),
      tellClients(payload),
      self.registration.showNotification(title, {
        body,
        tag: "lenslite-" + kind,
        renotify: true,
        data: { url: self.registration.scope || "/", kind },
      }),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || self.registration.scope || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ("focus" in client) {
          client.postMessage({ type: "lenslite-wake" });
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "lenslite-ping") {
    if (event.source && event.source.postMessage) event.source.postMessage({ type: "lenslite-pong" });
  }
});
