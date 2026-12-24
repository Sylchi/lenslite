import assert from "node:assert/strict";
import { S, loadAll, volWrite, volGet, volRemove } from "../src/lib/store";
import { getOrCreateIdentity } from "../src/lib/identity";
import { toB64url, fromB64url, deflateB64, inflateB64, verifyDeviceSignature } from "../src/lib/push";
import { toB64url as e2eToB64url } from "../src/lib/e2e";
import { handleStorageSyncPayload, localStorageManifest, resetStorageSyncTransfers, setStorageSyncOptions, setStorageSyncTransport, storageSyncSummary, syncStorageWithPeer } from "../src/lib/storage-sync";
import { cancelInvite, createInvite, currentIdentityVerification, fingerprintVerified, fingerprintReaderAvailable, fpEnroll, joinWithInvite, markPrivileged, publicFingerprintInfo, submitManualAccept, submitManualJoin, } from "../src/lib/devices";
import { bluetoothScanNearby, bluetoothSupported, hostInviteOverBluetooth, joinInviteOverBluetooth } from "../src/lib/bluetooth";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("PASS  " + name);
  }
  catch (error) {
    failed += 1;
    console.error("FAIL  " + name + "\n      " + (error && error.stack ? error.stack : String(error)));
  }
}

const encoder = new TextEncoder();
const encoderUrl = (bytes) => toB64url(bytes);

async function makeControl(obj) {
  return "LL1." + await deflateB64(JSON.stringify(obj));
}
async function decodeControl(code) {
  assert.match(code, /^LL1\./);
  assert.ok(!code.startsWith("LL1.LL1."), "code must not carry a double LL1. prefix");
  return JSON.parse(await inflateB64(code.slice(4)));
}

await test("identity reporting does not claim fingerprint hardware verification", async () => {
  await loadAll();
  assert.equal(fingerprintVerified(), false);
  assert.deepEqual(currentIdentityVerification().fingerprintVerified, false);
  assert.equal(publicFingerprintInfo().verified, false);
  assert.equal(publicFingerprintInfo().method, "none");
  markPrivileged("platform");
  const platform = currentIdentityVerification();
  assert.equal(platform.verified, true);
  assert.equal(platform.method, "platform");
  assert.equal(platform.fingerprintVerified, false);
  const pub = publicFingerprintInfo();
  assert.equal(pub.verified, false);
  assert.equal(pub.method, "platform");
});

await test("out-of-band invite join produces a single-prefixed manual LL1 code", async () => {
  markPrivileged("platform");
  const identity = await getOrCreateIdentity();
  assert.match(identity.pub, /^[A-Za-z0-9_-]+$/);

  const inviterPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const inviterPub = encoderUrl(new Uint8Array(await crypto.subtle.exportKey("raw", inviterPair.publicKey)));
  const inviteId = "inv_device_test_1";
  const challenge = encoderUrl(crypto.getRandomValues(new Uint8Array(24)));
  const invite = {
    v: 1,
    kind: "invite",
    id: inviteId,
    createdAt: Date.now(),
    from: {
      deviceId: "dev_inviter_test",
      name: "Inviter Phone",
      pub: inviterPub,
      e2ePub: "",
      kind: "human",
      platform: "Android",
      fingerprint: { verified: false, method: "platform" },
    },
    challenge,
    push: null,
    sdp: "",
  };
  const inviteCode = await makeControl(invite);
  assert.deepEqual(await decodeControl(inviteCode), invite);

  const joined = await joinWithInvite(inviteCode);
  assert.equal(joined.ok, true, joined.error);
  assert.equal(joined.sent, false);
  assert.equal(typeof joined.manualCode, "string");
  assert.match(joined.manualCode, /^LL1\./);
  assert.ok(!joined.manualCode.startsWith("LL1.LL1."), "manual join code was double-prefixed");
  assert.match(joined.webrtcError || "", /carries no WebRTC offer/);

  const rec = S.invites.find((i) => i.id === inviteId && i.direction === "join");
  assert.ok(rec);
  assert.equal(rec.status, "manual");
  assert.equal(rec.fallbackCode, joined.manualCode);
  assert.ok(rec.joinMeta);
  assert.equal(rec.joinMeta.inviteId, inviteId);
  assert.equal(rec.joinMeta.inviterPub, inviterPub);
  assert.equal(rec.joinMeta.ourPub, identity.pub);
  assert.ok(rec.joinMeta.nonce);

  const joinPayload = await decodeControl(joined.manualCode);
  assert.equal(joinPayload.kind, "join");
  assert.equal(joinPayload.inviteId, inviteId);
  assert.equal(joinPayload.from.pub, identity.pub);
  assert.equal(fromB64url(joinPayload.sig).length, 64);
  const joinMsg = "lenslite-join-v1|" + inviteId + "|" + challenge + "|" + identity.pub + "|" + joinPayload.nonce;
  assert.equal(await verifyDeviceSignature(identity.pub, joinMsg, joinPayload.sig), true);
  assert.equal(joinPayload.nonce, rec.joinMeta.nonce);
});

await test("reload-style out-of-band accept uses persisted join metadata and verifies signature", async () => {
  const identity = await getOrCreateIdentity();
  const inviterPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const inviterPub = encoderUrl(new Uint8Array(await crypto.subtle.exportKey("raw", inviterPair.publicKey)));
  const challenge = encoderUrl(crypto.getRandomValues(new Uint8Array(24)));
  const invite = {
    v: 1,
    kind: "invite",
    id: "inv_device_test_2",
    createdAt: Date.now(),
    from: {
      deviceId: "dev_inviter_test_2",
      name: "Inviter Phone 2",
      pub: inviterPub,
      e2ePub: "",
      kind: "human",
      platform: "Android",
      fingerprint: { verified: false, method: "platform" },
    },
    challenge,
    push: null,
    sdp: "",
  };
  const joined = await joinWithInvite(await makeControl(invite));
  assert.equal(joined.ok, true, joined.error);
  const joinPayload = await decodeControl(joined.manualCode);
  const liveRec = S.invites.find((i) => i.id === invite.id && i.direction === "join");
  assert.ok(liveRec && liveRec.joinMeta);
  assert.equal(joinPayload.from.pub, identity.pub);
  assert.equal(liveRec.joinMeta.ourPub, identity.pub);

  // Drop the in-memory pending join session while keeping the persisted record.
  cancelInvite(invite.id);
  assert.ok(S.invites.find((i) => i.id === invite.id && i.direction === "join")?.joinMeta);

  const acceptMsg = "lenslite-accept-v1|" + invite.id + "|" + joinPayload.nonce + "|" + joinPayload.from.pub;
  const sig = encoderUrl(new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    inviterPair.privateKey,
    encoder.encode(acceptMsg)
  )));
  const accept = {
    v: 1,
    kind: "accept",
    inviteId: invite.id,
    sig,
    nonce: joinPayload.nonce,
    from: {
      deviceId: invite.from.deviceId,
      name: invite.from.name,
      pub: inviterPub,
      e2ePub: "",
      kind: "human",
      platform: "Android",
      fingerprint: { verified: false, method: "platform" },
    },
  };
  const acceptCode = await makeControl(accept);
  assert.deepEqual(await decodeControl(acceptCode), accept);

  const bad = await submitManualAccept(await makeControl({
    ...accept,
    sig: encoderUrl(new Uint8Array(64).fill(7)),
  }));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /did not verify/);

  const accepted = await submitManualAccept(acceptCode);
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(accepted.via, "relay");
  const acceptedRec = S.invites.find((i) => i.id === invite.id && i.direction === "join");
  assert.equal(acceptedRec.status, "accepted");
  assert.equal(acceptedRec.acceptSig, sig);
  assert.equal(acceptedRec.joinMeta.challenge, challenge);
  const peer = S.devices.find((d) => d.id === invite.from.deviceId);
  assert.ok(peer);
  assert.equal(peer.pub, inviterPub);
  assert.equal(peer.transport, "mesh-relay");
  assert.equal(peer.fingerprint?.verified, false);
});

await test("inviter accepts a manual join after reload without a live WebRTC offer", async () => {
  const identity = await getOrCreateIdentity();
  const created = await createInvite();
  assert.equal(created.ok, true, created.error);
  assert.match(created.code, /^LL1\./);
  assert.match(created.link, /#join=LL1\./);
  const inviteRec = S.invites.find((i) => i.id === created.id);
  assert.ok(inviteRec && inviteRec.challenge);
  assert.ok(!inviteRec.link.startsWith("LL1."));

  const joinerPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const joinerPub = encoderUrl(new Uint8Array(await crypto.subtle.exportKey("raw", joinerPair.publicKey)));
  const joinNonce = encoderUrl(crypto.getRandomValues(new Uint8Array(24)));
  const joinMsg = "lenslite-join-v1|" + created.id + "|" + inviteRec.challenge + "|" + joinerPub + "|" + joinNonce;
  const joinSig = encoderUrl(new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    joinerPair.privateKey,
    encoder.encode(joinMsg)
  )));
  const join = {
    v: 1,
    kind: "join",
    inviteId: created.id,
    from: {
      deviceId: "dev_joiner_reload",
      name: "Joiner Phone",
      pub: joinerPub,
      e2ePub: "",
      kind: "human",
      platform: "Android",
      fingerprint: { verified: false, method: "platform" },
    },
    answer: "",
    sig: joinSig,
    nonce: joinNonce,
    push: null,
  };

  const result = await submitManualJoin(created.id, await makeControl(join));
  assert.equal(result.ok, true, result.error);
  const rec = S.invites.find((i) => i.id === created.id);
  assert.equal(rec.status, "accepted");
  assert.equal(rec.peerDeviceId, "dev_joiner_reload");
  assert.ok(rec.acceptCode);
  assert.match(rec.acceptCode, /^LL1\./);
  assert.ok(!rec.acceptCode.startsWith("LL1.LL1."), "accept code was double-prefixed");
  const accept = await decodeControl(rec.acceptCode);
  assert.equal(accept.kind, "accept");
  assert.equal(accept.inviteId, created.id);
  assert.equal(accept.nonce, joinNonce);
  const acceptMsg = "lenslite-accept-v1|" + created.id + "|" + joinNonce + "|" + joinerPub;
  assert.equal(await verifyDeviceSignature(identity.pub, acceptMsg, accept.sig), true);

  const peer = S.devices.find((d) => d.id === "dev_joiner_reload");
  assert.ok(peer);
  assert.equal(peer.pub, joinerPub);
  assert.equal(peer.transport, "mesh-relay");
  assert.equal(peer.fingerprint?.verified, false);
});

await test("storage sync requests, receives and applies a newer remote volume file", async () => {
  resetStorageSyncTransfers();
  setStorageSyncOptions({ enabled: true, autoSync: false });
  const sent = [];
  setStorageSyncTransport(async (to, payload) => {
    sent.push({ to, payload });
    return { ok: true };
  });
  try {
    const stamp = Date.now();
    const path = "/incoming-" + stamp + ".txt";
    const key = "default/syncvol/incoming-" + stamp + ".txt";
    const ts = stamp + 5000;
    const content = "remote storage payload \u2713 \u00e9";
    await handleStorageSyncPayload("peer_storage_a", {
      t: "storage-sync-manifest",
      reqId: "req-incoming",
      files: [{ key, ns: "default", name: "syncvol", path, updatedAt: ts, size: content.length, hash: "" }],
      tombstones: {},
    });
    const req = sent.find((x) => x.payload.t === "storage-sync-request");
    assert.ok(req, "receiver should request the newer remote file");
    assert.equal(req.to, "peer_storage_a");
    assert.deepEqual(req.payload.keys, [key]);

    await handleStorageSyncPayload("peer_storage_a", {
      t: "storage-sync-chunk",
      reqId: "req-incoming:req",
      transferId: "chunk-incoming",
      key,
      ns: "default",
      name: "syncvol",
      path,
      updatedAt: ts,
      hash: "",
      size: content.length,
      index: 0,
      total: 1,
      data: e2eToB64url(new TextEncoder().encode(content)),
    });
    assert.equal(volGet("default", "syncvol", path), content);

    sent.length = 0;
    await handleStorageSyncPayload("peer_storage_a", {
      t: "storage-sync-manifest",
      reqId: "req-repeat",
      files: [{ key, ns: "default", name: "syncvol", path, updatedAt: ts, size: content.length, hash: "" }],
      tombstones: {},
    });
    assert.equal(sent.filter((x) => x.payload.t === "storage-sync-request").length, 0, "same timestamp/content should not re-request");
  }
  finally {
    setStorageSyncTransport(null);
  }
});

await test("storage sync pushes local newer files as chunks and rejects checksum mismatches", async () => {
  resetStorageSyncTransfers();
  setStorageSyncOptions({ enabled: true, autoSync: false });
  const sent = [];
  setStorageSyncTransport(async (to, payload) => {
    sent.push({ to, payload });
    return { ok: true };
  });
  try {
    const stamp = Date.now();
    const path = "/outgoing-" + stamp + ".txt";
    const key = "default/syncpush/outgoing-" + stamp + ".txt";
    const content = "local content that must reach the peer";
    volWrite("default", "syncpush", path, content);
    await handleStorageSyncPayload("peer_storage_b", {
      t: "storage-sync-manifest",
      reqId: "req-outgoing",
      files: [],
      tombstones: {},
    });
    const chunks = sent.filter((x) => x.to === "peer_storage_b" && x.payload.t === "storage-sync-chunk" && x.payload.key === key);
    assert.ok(chunks.length >= 1, "local missing file should be pushed");
    assert.equal(chunks[0].payload.ns, "default");
    assert.equal(chunks[0].payload.name, "syncpush");
    assert.equal(chunks[0].payload.path, path);
    const decoded = Buffer.concat(chunks.map((c) => Buffer.from(fromB64url(c.payload.data)))).toString("utf8");
    assert.equal(decoded, content);

    // A chunk whose declared hash does not match the content must be discarded.
    const badPath = "/bad-" + stamp + ".txt";
    const badKey = "default/syncpush/bad-" + stamp + ".txt";
    await handleStorageSyncPayload("peer_storage_b", {
      t: "storage-sync-chunk",
      transferId: "bad-transfer",
      key: badKey,
      ns: "default",
      name: "syncpush",
      path: badPath,
      updatedAt: stamp + 1000,
      hash: "deadbeef",
      size: 5,
      index: 0,
      total: 1,
      data: e2eToB64url(new TextEncoder().encode("hello")),
    });
    assert.equal(volGet("default", "syncpush", badPath), null);
  }
  finally {
    setStorageSyncTransport(null);
  }
});

await test("storage sync propagates delete markers both ways", async () => {
  resetStorageSyncTransfers();
  setStorageSyncOptions({ enabled: true, autoSync: false });
  const sent = [];
  setStorageSyncTransport(async (to, payload) => {
    sent.push({ to, payload });
    return { ok: true };
  });
  try {
    const stamp = Date.now();
    const path = "/gone-" + stamp + ".txt";
    const key = "default/syncdel/gone-" + stamp + ".txt";
    volWrite("default", "syncdel", path, "delete me");
    volRemove("default", "syncdel", path);
    await handleStorageSyncPayload("peer_storage_c", {
      t: "storage-sync-manifest",
      reqId: "req-del-push",
      files: [{ key, ns: "default", name: "syncdel", path, updatedAt: stamp - 1000, size: 9, hash: "" }],
      tombstones: {},
    });
    const tomb = sent.find((x) => x.payload.t === "storage-sync-tombstones");
    assert.ok(tomb, "local delete marker should be sent to peer");
    assert.ok(Number(tomb.payload.tombstones[key]) > 0);

    const remoteDelPath = "/remote-del-" + stamp + ".txt";
    const remoteDelKey = "default/syncdel/remote-del-" + stamp + ".txt";
    volWrite("default", "syncdel", remoteDelPath, "remove from remote");
    const delTs = Date.now() + 9000;
    await handleStorageSyncPayload("peer_storage_c", {
      t: "storage-sync-manifest",
      reqId: "req-del-recv",
      files: [{ key: remoteDelKey, ns: "default", name: "syncdel", path: remoteDelPath, updatedAt: stamp, size: 18, hash: "" }],
      tombstones: { [remoteDelKey]: delTs },
    });
    assert.equal(volGet("default", "syncdel", remoteDelPath), null, "remote tombstone should delete the local file");
    assert.ok(Number(S.storageSync.tombstones[remoteDelKey]) >= delTs);
  }
  finally {
    setStorageSyncTransport(null);
  }
});

await test("syncStorageWithPeer advertises a local manifest and updates summary stats", async () => {
  resetStorageSyncTransfers();
  setStorageSyncOptions({ enabled: true, autoSync: false });
  const sent = [];
  setStorageSyncTransport(async (to, payload) => {
    sent.push({ to, payload });
    return { ok: true };
  });
  try {
    const stamp = Date.now();
    const path = "/manifest-" + stamp + ".txt";
    volWrite("default", "syncsum", path, "manifest content");
    const res = await syncStorageWithPeer("peer_storage_d");
    assert.equal(res.ok, true);
    const msg = sent.find((x) => x.to === "peer_storage_d" && x.payload.t === "storage-sync-manifest");
    assert.ok(msg);
    const manifest = localStorageManifest();
    assert.ok(manifest.files.some((f) => f.ns === "default" && f.name === "syncsum" && f.path === path));
    assert.ok(msg.payload.files.some((f) => f.key === "default/syncsum" + path.replace(/^\//, "/")) || msg.payload.files.some((f) => f.path === path));
    const summary = storageSyncSummary();
    assert.ok(summary.files >= 1);
    assert.equal(summary.enabled, true);
    assert.equal(summary.autoSync, false);
    assert.ok(summary.peers >= 1);
  }
  finally {
    setStorageSyncTransport(null);
  }
});

await test("Bluetooth invite handoff returns a signed accept after verifying the joining device", async () => {
  markPrivileged("platform");
  const identity = await getOrCreateIdentity();
  const created = await createInvite();
  assert.equal(created.ok, true, created.error);
  const inviteRec = S.invites.find((i) => i.id === created.id);
  assert.ok(inviteRec && inviteRec.challenge);

  const joinerPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const joinerPub = encoderUrl(new Uint8Array(await crypto.subtle.exportKey("raw", joinerPair.publicKey)));
  const nonce = encoderUrl(crypto.getRandomValues(new Uint8Array(24)));
  const joinMsg = "lenslite-join-v1|" + created.id + "|" + inviteRec.challenge + "|" + joinerPub + "|" + nonce;
  const joinSig = encoderUrl(new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    joinerPair.privateKey,
    encoder.encode(joinMsg)
  )));
  const joinCode = await makeControl({
    v: 1,
    kind: "join",
    inviteId: created.id,
    from: {
      deviceId: "dev_bt_joiner_host_test",
      name: "Nearby Pixel",
      pub: joinerPub,
      e2ePub: "",
      kind: "human",
      platform: "Android",
      fingerprint: { verified: false, method: "platform" },
    },
    answer: "",
    sig: joinSig,
    nonce,
    push: null,
  });

  const sent = [];
  const previous = globalThis.window;
  globalThis.window = {};
  try {
    window.LensLiteAndroidRaw = {
      bluetoothHost(id, argsJson) {
        assert.equal(JSON.parse(argsJson).code, created.code);
        queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({
          ok: true,
          sessionId: "bt_host_session",
          code: joinCode,
          peerName: "Nearby Pixel",
        })));
      },
      bluetoothSend(id, argsJson) {
        const args = JSON.parse(argsJson);
        sent.push(args);
        queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({ ok: true })));
      },
      bluetoothScan() {},
      bluetoothJoin() {},
      bluetoothCancel() {},
    };
    assert.equal(bluetoothSupported(), true);
    const hosted = await hostInviteOverBluetooth({ inviteId: created.id, code: created.code });
    assert.equal(hosted.ok, true, hosted.error);
    assert.equal(hosted.peerName, "Nearby Pixel");
    assert.equal(hosted.peerDeviceId, "dev_bt_joiner_host_test");
    assert.match(hosted.acceptCode, /^LL1\./);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].sessionId, "bt_host_session");
    assert.equal(sent[0].code, hosted.acceptCode);

    const accept = await decodeControl(hosted.acceptCode);
    assert.equal(accept.kind, "accept");
    assert.equal(accept.inviteId, created.id);
    assert.equal(accept.nonce, nonce);
    const acceptMsg = "lenslite-accept-v1|" + created.id + "|" + nonce + "|" + joinerPub;
    assert.equal(await verifyDeviceSignature(identity.pub, acceptMsg, accept.sig), true);
    assert.equal(S.invites.find((i) => i.id === created.id)?.status, "accepted");
    assert.equal(S.devices.find((d) => d.id === "dev_bt_joiner_host_test")?.pub, joinerPub);
    assert.ok((S.deviceLog || []).some((l) => /Bluetooth invite handoff complete/.test(l.text)));
  }
  finally {
    if (previous === undefined)
      delete globalThis.window;
    else
      globalThis.window = previous;
  }
  assert.equal(bluetoothSupported(), false);
});

await test("Bluetooth join receives the invite, sends skip-push signed join and verifies accept", async () => {
  markPrivileged("platform");
  const inviterPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const inviterPub = encoderUrl(new Uint8Array(await crypto.subtle.exportKey("raw", inviterPair.publicKey)));
  const inviteId = "inv_bluetooth_joiner_test";
  const challenge = encoderUrl(crypto.getRandomValues(new Uint8Array(24)));
  const invite = {
    v: 1,
    kind: "invite",
    id: inviteId,
    createdAt: Date.now(),
    from: {
      deviceId: "dev_inviter_bluetooth",
      name: "Inviter Bluetooth Phone",
      pub: inviterPub,
      e2ePub: "",
      kind: "human",
      platform: "Android",
      fingerprint: { verified: false, method: "platform" },
    },
    challenge,
    push: null,
    sdp: "",
  };
  const inviteCode = await makeControl(invite);
  let sentJoinCode = "";
  const previous = globalThis.window;
  globalThis.window = {};
  try {
    window.LensLiteAndroidRaw = {
      bluetoothHost() {},
      bluetoothScan() {},
      bluetoothJoin(id, argsJson) {
        assert.equal(JSON.parse(argsJson).address, "AA:BB:CC:DD:EE:FF");
        queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({
          ok: true,
          sessionId: "bt_join_session",
          code: inviteCode,
          peerName: "Inviter Bluetooth Phone",
        })));
      },
      bluetoothSend(id, argsJson) {
        const args = JSON.parse(argsJson);
        sentJoinCode = args.code;
        (async () => {
          try {
            assert.equal(args.sessionId, "bt_join_session");
            const join = await decodeControl(args.code);
            assert.equal(join.kind, "join");
            assert.equal(join.push, null, "Bluetooth join must not depend on Web Push");
            const acceptMsg = "lenslite-accept-v1|" + inviteId + "|" + join.nonce + "|" + join.from.pub;
            const sig = encoderUrl(new Uint8Array(await crypto.subtle.sign(
              { name: "ECDSA", hash: "SHA-256" },
              inviterPair.privateKey,
              encoder.encode(acceptMsg)
            )));
            const acceptCode = await makeControl({
              v: 1,
              kind: "accept",
              inviteId,
              sig,
              nonce: join.nonce,
              from: {
                deviceId: invite.from.deviceId,
                name: invite.from.name,
                pub: inviterPub,
                e2ePub: "",
                kind: "human",
                platform: "Android",
                fingerprint: { verified: false, method: "platform" },
              },
            });
            window.__lensliteNativeResolve(id, JSON.stringify({ ok: true, code: acceptCode }));
          }
          catch (e) {
            window.__lensliteNativeResolve(id, JSON.stringify({ ok: false, error: String(e) }));
          }
        })();
      },
      bluetoothCancel() {},
    };
    const joined = await joinInviteOverBluetooth({ address: "AA:BB:CC:DD:EE:FF" });
    assert.equal(joined.ok, true, joined.error);
    assert.equal(joined.inviter, "Inviter Bluetooth Phone");
    assert.equal(joined.via, "bluetooth");
    assert.match(sentJoinCode, /^LL1\./);
    assert.ok(!sentJoinCode.startsWith("LL1.LL1."));
    const rec = S.invites.find((i) => i.id === inviteId && i.direction === "join");
    assert.equal(rec.status, "accepted");
    assert.equal(rec.joinMeta.via, "bluetooth");
    assert.equal(rec.joinMeta.inviterPub, inviterPub);
    const peer = S.devices.find((d) => d.id === invite.from.deviceId);
    assert.ok(peer);
    assert.equal(peer.pub, inviterPub);
    assert.ok((S.deviceLog || []).some((l) => /Joined Inviter Bluetooth Phone over Bluetooth/.test(l.text)));
  }
  finally {
    if (previous === undefined)
      delete globalThis.window;
    else
      globalThis.window = previous;
  }
});

await test("Bluetooth helper degrades cleanly without the native bridge and normalizes scan results", async () => {
  const previous = globalThis.window;
  globalThis.window = {};
  try {
    assert.equal(bluetoothSupported(), false);
    const scanned = await bluetoothScanNearby({ durationMs: 4000 });
    assert.equal(scanned.ok, false);
    assert.match(scanned.error, /Vision Android app/);
    window.LensLiteAndroidRaw = {
      bluetoothHost() {},
      bluetoothScan(id, argsJson) {
        assert.equal(JSON.parse(argsJson).durationMs, 4000);
        queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({
          ok: true,
          devices: [
            { address: "11:22:33:44:55:66", name: "Pixel Nearby", bonded: true, rssi: -42 },
            { address: "", name: "invalid" },
          ],
        })));
      },
      bluetoothJoin() {},
      bluetoothSend() {},
      bluetoothCancel() {},
    };
    const res = await bluetoothScanNearby({ durationMs: 4000 });
    assert.equal(res.ok, true);
    assert.deepEqual(res.devices, [
      { name: "Pixel Nearby", address: "11:22:33:44:55:66", bonded: true, rssi: -42 },
    ]);
  }
  finally {
    if (previous === undefined)
      delete globalThis.window;
    else
      globalThis.window = previous;
  }
});

await test("web enrollment does not wait on the WASI daemon and reports unavailable platform biometrics", async () => {
    const before = { ...S.fingerprint };
    S.fingerprint = { ...S.fingerprint, busy: "", enrolling: false, error: "", status: "idle" };
    try {
        assert.equal(fingerprintReaderAvailable(), false);
        const started = Date.now();
        const ok = await fpEnroll();
        assert.equal(ok, false);
        assert.ok(Date.now() - started < 2000, "fpEnroll must not block waiting for the WASI daemon");
        assert.match(S.fingerprint.error, /No fingerprint reader is connected/);
    }
    finally {
        S.fingerprint = before;
    }
});

console.log(`\n${passed}/${passed + failed} device checks passed`);
if (failed)
  process.exit(1);
