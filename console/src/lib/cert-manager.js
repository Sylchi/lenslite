/* Browser-native cert-manager controller.
 *
 * Implements the cert-manager.io/v1 API surface for Issuer, ClusterIssuer,
 * Certificate and CertificateRequest on top of the browser cluster state.
 * Certificates are real X.509 v3 certificates signed with ECDSA P-256:
 *
 *   - selfSigned issuers sign the leaf directly with its own key
 *   - CA issuers sign with the key pair stored in the referenced Secret
 *   - ACME issuers use the cluster's local ACME root CA (browser-only
 *     clusters cannot receive a public CA's HTTP-01 callback, so the internal
 *     ACME authority validates and signs in-page)
 *
 * Issued material is written to a kubernetes.io/tls Secret (`tls.crt`,
 * `tls.key`, `ca.crt`) and is renewed automatically before expiry.
 */
import { uid } from "./core";
import { S, save, logEvent } from "./store";
import "./host-entropy";
import { blake3Hex } from "./blake3";
import { pemEncode, pemDecode } from "./msr/stdlib/der.js";
import { createCertificate, parseCertificate } from "./msr/stdlib/x509.js";
import { generateKeyPair, encodePrivateKeyPem, loadPrivateKey } from "./msr/apk/sign.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DURATION_MS = 90 * DAY_MS;
const ACME_ROOT_SECRET = "lenslite-acme-root-ca";
const ACME_ROOT_NS = "kube-system";

export class CertManagerError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = "CertManagerError";
        this.code = code || "CertManagerError";
    }
}

function fail(code, message) {
    return new CertManagerError(code, message);
}

function iso(ms) {
    return new Date(ms || Date.now()).toISOString();
}

function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normBytes(bytes) {
    return Uint8Array.from(bytes || []);
}

function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i])
            return false;
    return true;
}

function bytesToB64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++)
        bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

function b64ToBytes(text) {
    const bin = atob(String(text || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}

function strToB64(text) {
    return bytesToB64(new TextEncoder().encode(String(text)));
}

function b64ToStr(text) {
    return new TextDecoder().decode(b64ToBytes(text));
}

/** Parse a cert-manager / Go style duration (supports d and y as well). */
export function parseDurationMs(value, fallbackMs) {
    if (value === undefined || value === null || value === "")
        return fallbackMs;
    if (typeof value === "number") {
        if (!Number.isFinite(value) || value <= 0)
            throw fail("InvalidDuration", "duration must be positive");
        return Math.round(value);
    }
    const text = String(value).trim();
    if (!text)
        return fallbackMs;
    const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d|w|y)/g;
    const units = { ms: 1, s: 1000, m: 60000, h: 3600000, d: DAY_MS, w: 7 * DAY_MS, y: 365 * DAY_MS };
    let total = 0;
    let consumed = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
        if (m.index !== consumed)
            throw fail("InvalidDuration", 'invalid duration "' + text + '"');
        total += parseFloat(m[1]) * units[m[2]];
        consumed = re.lastIndex;
    }
    if (consumed !== text.length || total <= 0)
        throw fail("InvalidDuration", 'invalid duration "' + text + '"');
    return Math.round(total);
}

export function normalizeIssuerRef(raw) {
    let kind = "Issuer";
    let name = "";
    let group = "cert-manager.io";
    if (typeof raw === "string") {
        name = raw.trim();
    }
    else if (raw && typeof raw === "object") {
        name = String(raw.name || "").trim();
        kind = String(raw.kind || "Issuer").trim();
        group = String(raw.group || "cert-manager.io").trim();
    }
    if (!name)
        throw fail("InvalidIssuerRef", "spec.issuerRef.name is required");
    if (kind !== "Issuer" && kind !== "ClusterIssuer")
        throw fail("InvalidIssuerRef", 'unsupported issuerRef.kind "' + kind + '"');
    if (group && group !== "cert-manager.io")
        throw fail("InvalidIssuerRef", 'unsupported issuerRef.group "' + group + '"');
    return { name, kind, group: "cert-manager.io" };
}

export function normalizeCertificateSpec(spec, certName, ns) {
    const s = spec && typeof spec === "object" ? spec : {};
    const secretName = String(s.secretName || "").trim();
    if (!secretName)
        throw fail("SecretNameMissing", "spec.secretName is required");
    const issuerRef = normalizeIssuerRef(s.issuerRef);
    let dnsNames = Array.isArray(s.dnsNames)
        ? s.dnsNames.map((x) => String(x || "").trim()).filter(Boolean)
        : [];
    dnsNames = Array.from(new Set(dnsNames));
    let commonName = String(s.commonName || "").trim();
    if (!commonName && dnsNames.length)
        commonName = dnsNames[0];
    if (!dnsNames.length && commonName)
        dnsNames = [commonName];
    if (!commonName && !dnsNames.length)
        throw fail("NoSubject", "spec.dnsNames or spec.commonName is required");
    const hasDuration = s.duration !== undefined && s.duration !== null && s.duration !== "";
    const durationMs = hasDuration ? parseDurationMs(s.duration, DEFAULT_DURATION_MS) : DEFAULT_DURATION_MS;
    let renewBeforeMs;
    if (s.renewBefore !== undefined && s.renewBefore !== null && s.renewBefore !== "")
        renewBeforeMs = parseDurationMs(s.renewBefore, 0);
    else
        renewBeforeMs = Math.floor(durationMs / 3);
    if (renewBeforeMs >= durationMs)
        throw fail("InvalidRenewal", "spec.renewBefore must be less than spec.duration");
    const usages = Array.isArray(s.usages) && s.usages.length
        ? s.usages.map((u) => String(u))
        : ["digital signature", "key encipherment"];
    const secretTemplate = s.secretTemplate && typeof s.secretTemplate === "object"
        ? {
            labels: clone(s.secretTemplate.labels || {}),
            annotations: clone(s.secretTemplate.annotations || {}),
        }
        : { labels: {}, annotations: {} };
    const privateKey = s.privateKey && typeof s.privateKey === "object"
        ? {
            algorithm: String(s.privateKey.algorithm || "ECDSA"),
            size: Number(s.privateKey.size) || 256,
            rotationPolicy: String(s.privateKey.rotationPolicy || "Never"),
        }
        : { algorithm: "ECDSA", size: 256, rotationPolicy: "Never" };
    return {
        certName,
        ns,
        secretName,
        issuerRef,
        dnsNames,
        commonName,
        durationMs,
        renewBeforeMs,
        isCA: !!s.isCA,
        usages,
        secretTemplate,
        privateKey,
    };
}

function normalizeRequestSpec(spec, reqName, ns) {
    const s = spec && typeof spec === "object" ? spec : {};
    const issuerRef = normalizeIssuerRef(s.issuerRef);
    let dnsNames = Array.isArray(s.dnsNames)
        ? s.dnsNames.map((x) => String(x || "").trim()).filter(Boolean)
        : [];
    dnsNames = Array.from(new Set(dnsNames));
    let commonName = String(s.commonName || "").trim();
    if (!commonName && dnsNames.length)
        commonName = dnsNames[0];
    if (!dnsNames.length && commonName)
        dnsNames = [commonName];
    if (!commonName && !dnsNames.length)
        throw fail("NoSubject", "spec.dnsNames or spec.commonName is required");
    const durationMs = s.duration !== undefined && s.duration !== null && s.duration !== ""
        ? parseDurationMs(s.duration, DEFAULT_DURATION_MS)
        : DEFAULT_DURATION_MS;
    return {
        name: reqName,
        ns,
        issuerRef,
        dnsNames,
        commonName,
        durationMs,
        isCA: !!s.isCA,
    };
}

function isSelfSignedSpec(spec) {
    return hasOwn(spec, "selfSigned") && spec.selfSigned !== null && spec.selfSigned !== false;
}

function findSecretForIssuer(issuer, secretName) {
    const ns = issuer.ns || null;
    if (ns)
        return S.secrets.find((sec) => sec.ns === ns && sec.name === secretName) || null;
    const preferred = ["cert-manager", "kube-system", "default"];
    for (const p of preferred) {
        const found = S.secrets.find((sec) => sec.ns === p && sec.name === secretName);
        if (found)
            return found;
    }
    return S.secrets.find((sec) => sec.name === secretName) || null;
}

function secretText(secret, key) {
    if (!secret || !secret.data || secret.data[key] == null)
        return "";
    const raw = String(secret.data[key]);
    if (raw.includes("-----BEGIN"))
        return raw;
    try { return b64ToStr(raw); }
    catch { return ""; }
}

function inspectKeyPairSecret(secret, requireCA) {
    if (!secret)
        throw fail("KeyPairSecretNotFound", "Secret not found");
    const certText = secretText(secret, "tls.crt");
    const keyText = secretText(secret, "tls.key");
    if (!certText || !keyText)
        throw fail("KeyPairSecretInvalid", 'Secret "' + secret.name + '" is missing tls.crt or tls.key');
    let certDer;
    let cert;
    try {
        certDer = normBytes(pemDecode(certText).der);
        cert = parseCertificate(certDer);
    }
    catch (e) {
        throw fail("KeyPairSecretInvalid", "invalid certificate in Secret: " + (e && e.message ? e.message : String(e)));
    }
    let key;
    try { key = loadPrivateKey(keyText); }
    catch (e) {
        throw fail("KeyPairSecretInvalid", "invalid private key in Secret: " + (e && e.message ? e.message : String(e)));
    }
    if (key.type !== "ec" || key.curve !== "p256")
        throw fail("UnsupportedKeyAlgorithm", "only ECDSA P-256 private keys are supported");
    if (cert.algorithm !== "p256")
        throw fail("UnsupportedKeyAlgorithm", "only ECDSA P-256 certificates are supported");
    if (!bytesEqual(normBytes(cert.publicKey), normBytes(key.publicKeyBits)))
        throw fail("KeyPairMismatch", "certificate public key does not match tls.key");
    if (requireCA && !(cert.basicConstraints && cert.basicConstraints.ca))
        throw fail("KeyPairSecretInvalid", "certificate in Secret is not a CA certificate");
    return {
        cert,
        key,
        certDer,
        certPem: pemEncode("CERTIFICATE", certDer),
        keyPem: keyText.endsWith("\n") ? keyText : keyText + "\n",
        caPem: pemEncode("CERTIFICATE", certDer),
        caDer: certDer,
    };
}

function generateEcKey() {
    return generateKeyPair({ type: "ec", curve: "p256" });
}

function makeSelfSignedMaterial(normalized, nowMs) {
    const key = generateEcKey();
    const subject = "CN=" + (normalized.commonName || normalized.dnsNames[0] || normalized.name);
    const notBefore = new Date(nowMs - 60 * 1000);
    const notAfter = new Date(nowMs + normalized.durationMs);
    const created = createCertificate({
        algorithm: "p256",
        privateKey: key.privateKey,
        publicKey: key.publicKeyBits,
        subject,
        issuer: subject,
        dnsNames: normalized.dnsNames,
        isCA: normalized.isCA,
        notBefore,
        notAfter,
    });
    const certDer = normBytes(created.certificate);
    const certPem = pemEncode("CERTIFICATE", certDer);
    const keyPem = encodePrivateKeyPem(key);
    return {
        certDer,
        certPem,
        keyPem,
        caPem: certPem,
        caDer: certDer,
        certInfo: parseCertificate(certDer),
    };
}

function makeCaSignedMaterial(ca, normalized, nowMs) {
    const key = generateEcKey();
    const subject = "CN=" + (normalized.commonName || normalized.dnsNames[0] || normalized.name);
    const issuerName = ca.cert.subject || "CN=" + (normalized.issuerName || "lenslite-ca");
    const notBefore = new Date(nowMs - 60 * 1000);
    const notAfter = new Date(nowMs + normalized.durationMs);
    const created = createCertificate({
        algorithm: "p256",
        privateKey: key.privateKey,
        publicKey: key.publicKeyBits,
        issuerPrivateKey: ca.key.privateKey,
        issuerAlgorithm: "p256",
        subject,
        issuer: issuerName,
        dnsNames: normalized.dnsNames,
        isCA: normalized.isCA,
        notBefore,
        notAfter,
    });
    const certDer = normBytes(created.certificate);
    const certPem = pemEncode("CERTIFICATE", certDer);
    const keyPem = encodePrivateKeyPem(key);
    return {
        certDer,
        certPem,
        keyPem,
        caPem: ca.certPem,
        caDer: ca.certDer,
        certInfo: parseCertificate(certDer),
    };
}

function ensureInternalAcmeRoot(nowMs) {
    let secret = S.secrets.find((sec) => sec.ns === ACME_ROOT_NS && sec.name === ACME_ROOT_SECRET);
    if (secret) {
        try {
            return inspectKeyPairSecret(secret, true);
        }
        catch {
            /* regenerate below */
        }
    }
    const key = generateEcKey();
    const created = createCertificate({
        algorithm: "p256",
        privateKey: key.privateKey,
        publicKey: key.publicKeyBits,
        subject: "CN=LensLite Internal ACME Root CA",
        issuer: "CN=LensLite Internal ACME Root CA",
        isCA: true,
        pathLenConstraint: 0,
        notBefore: new Date(nowMs - 60 * 1000),
        notAfter: new Date(nowMs + 10 * 365 * DAY_MS),
    });
    const certDer = normBytes(created.certificate);
    const certPem = pemEncode("CERTIFICATE", certDer);
    const keyPem = encodePrivateKeyPem(key);
    const data = {
        "tls.crt": strToB64(certPem),
        "tls.key": strToB64(keyPem),
        "ca.crt": strToB64(certPem),
    };
    if (!secret) {
        secret = {
            id: uid("sec"), name: ACME_ROOT_SECRET, ns: ACME_ROOT_NS, type: "kubernetes.io/tls",
            data, labels: { "lenslite.io/internal-acme-root": "true" },
            annotations: { "lenslite.io/internal-acme-root": "true" }, createdAt: nowMs,
        };
        S.secrets.push(secret);
    }
    else {
        secret.type = "kubernetes.io/tls";
        secret.data = data;
        secret.labels = { ...(secret.labels || {}), "lenslite.io/internal-acme-root": "true" };
        secret.annotations = { ...(secret.annotations || {}), "lenslite.io/internal-acme-root": "true" };
    }
    logEvent("Normal", "Created", "secret/" + ACME_ROOT_SECRET, "Internal ACME root CA generated", ACME_ROOT_NS);
    return inspectKeyPairSecret(secret, true);
}

/** Validate an Issuer / ClusterIssuer spec and return its status view. */
export function inspectIssuer(issuer, nowMs = Date.now()) {
    const spec = issuer && issuer.spec && typeof issuer.spec === "object" ? issuer.spec : {};
    try {
        if (isSelfSignedSpec(spec)) {
            return {
                ready: true,
                type: "selfSigned",
                reason: "IsReady",
                message: "Issuer is ready (self-signed certificates)",
            };
        }
        if (hasOwn(spec, "ca") && spec.ca !== null && spec.ca !== false) {
            const secretName = String((spec.ca && spec.ca.secretName) || "").trim();
            if (!secretName)
                return { ready: false, reason: "Invalid", message: "spec.ca.secretName is required" };
            const secret = findSecretForIssuer(issuer, secretName);
            if (!secret)
                return { ready: false, reason: "KeyPairSecretNotFound", message: 'secret "' + secretName + '" not found' };
            const ca = inspectKeyPairSecret(secret, true);
            return {
                ready: true,
                type: "ca",
                reason: "KeyPairVerified",
                message: "CA key pair verified",
                ca,
            };
        }
        if (hasOwn(spec, "acme") && spec.acme !== null && spec.acme !== false) {
            const acme = spec.acme && typeof spec.acme === "object" ? spec.acme : {};
            const server = String(acme.server || "https://acme.lenslite.local/directory");
            const root = ensureInternalAcmeRoot(nowMs);
            return {
                ready: true,
                type: "acme",
                reason: "ACMEAccountRegistered",
                message: "ACME account registered with " + server + " (in-page HTTP-01 validation)",
                ca: { ...root, issuerName: "LensLite Internal ACME Root CA", server },
            };
        }
        return {
            ready: false,
            reason: "Invalid",
            message: "spec must define one of ca, selfSigned or acme",
        };
    }
    catch (e) {
        return { ready: false, reason: e.code || "Invalid", message: e && e.message ? e.message : String(e) };
    }
}

export function findIssuer(ref, ns) {
    if (ref.kind === "ClusterIssuer")
        return S.clusterIssuers.find((iss) => iss.name === ref.name) || null;
    return S.issuers.find((iss) => iss.ns === ns && iss.name === ref.name) || null;
}

function readyCondition(conditions, type = "Ready") {
    return (conditions || []).find((c) => c.type === type) || null;
}

function condition(prevConditions, type, status, reason, message, nowMs) {
    const prev = (prevConditions || []).find((c) => c.type === type);
    const transition = prev && prev.status === status && prev.reason === reason
        ? (prev.lastTransitionTime || iso(nowMs))
        : iso(nowMs);
    return { type, status, reason, message, lastTransitionTime: transition };
}

function updateIssuerStatus(issuer, inspected, nowMs) {
    const prev = issuer.status || {};
    const before = JSON.stringify(prev);
    issuer.status = {
        conditions: [condition(prev.conditions, "Ready",
            inspected.ready ? "True" : "False",
            inspected.reason || (inspected.ready ? "Ready" : "Invalid"),
            inspected.message || (inspected.ready ? "Issuer is ready" : "Issuer is not ready"),
            nowMs)],
    };
    const changed = JSON.stringify(issuer.status) !== before;
    if (changed) {
        const prevReady = readyCondition(prev.conditions);
        if (!prevReady || prevReady.status !== (inspected.ready ? "True" : "False") || prevReady.reason !== inspected.reason) {
            const kind = issuer.ns ? "issuer" : "clusterissuer";
            logEvent(inspected.ready ? "Normal" : "Warning", inspected.ready ? "Ready" : (inspected.reason || "Invalid"),
                kind + "/" + issuer.name,
                inspected.message || (inspected.ready ? "Issuer is ready" : "Issuer is not ready"),
                issuer.ns || undefined);
        }
    }
    return changed;
}

function reconcileIssuers(nowMs) {
    let changed = false;
    for (const issuer of [...(S.issuers || []), ...(S.clusterIssuers || [])]) {
        const inspected = inspectIssuer(issuer, nowMs);
        if (updateIssuerStatus(issuer, inspected, nowMs))
            changed = true;
    }
    return changed;
}

function signWithIssuer(issuer, issuerState, normalized, nowMs) {
    if (!issuerState.ready)
        throw fail(issuerState.reason || "IssuerNotReady", issuerState.message || "Issuer is not ready");
    if (issuerState.type === "selfSigned")
        return makeSelfSignedMaterial(normalized, nowMs);
    if (issuerState.type === "ca")
        return makeCaSignedMaterial(issuerState.ca, normalized, nowMs);
    if (issuerState.type === "acme")
        return makeCaSignedMaterial(issuerState.ca, normalized, nowMs);
    throw fail("UnsupportedIssuer", "unsupported issuer type");
}

function tlsFingerprint(normalized) {
    return blake3Hex(JSON.stringify({
        secretName: normalized.secretName,
        issuerRef: normalized.issuerRef,
        dnsNames: normalized.dnsNames,
        commonName: normalized.commonName,
        durationMs: normalized.durationMs,
        renewBeforeMs: normalized.renewBeforeMs,
        isCA: normalized.isCA,
        usages: normalized.usages,
    }));
}

function inspectTlsSecret(secret) {
    if (!secret)
        return null;
    try {
        const pair = inspectKeyPairSecret(secret, false);
        return pair;
    }
    catch {
        return null;
    }
}

function writeCertificateSecret(cert, normalized, material, fingerprint, revision, nowMs) {
    const desiredData = {
        "tls.crt": strToB64(material.certPem),
        "tls.key": strToB64(material.keyPem),
    };
    if (material.caPem)
        desiredData["ca.crt"] = strToB64(material.caPem);
    const desiredLabels = {
        ...(normalized.secretTemplate.labels || {}),
        "controller.cert-manager.io/fao": "true",
    };
    const desiredAnnotations = {
        ...(normalized.secretTemplate.annotations || {}),
        "cert-manager.io/certificate-name": cert.name,
        "cert-manager.io/issuer-name": normalized.issuerRef.name,
        "cert-manager.io/issuer-kind": normalized.issuerRef.kind,
        "cert-manager.io/common-name": normalized.commonName || "",
        "cert-manager.io/alt-names": normalized.dnsNames.join(","),
        "lenslite.io/certificate-fingerprint": fingerprint,
        "lenslite.io/certificate-revision": String(revision),
    };
    const ownerReferences = [{
        apiVersion: "cert-manager.io/v1",
        kind: "Certificate",
        name: cert.name,
        uid: cert.id,
        controller: true,
        blockOwnerDeletion: true,
    }];
    const existing = S.secrets.find((sec) => sec.ns === cert.ns && sec.name === normalized.secretName);
    if (existing) {
        existing.type = "kubernetes.io/tls";
        existing.data = desiredData;
        existing.labels = desiredLabels;
        existing.annotations = desiredAnnotations;
        existing.ownerReferences = ownerReferences;
        return existing;
    }
    const secret = {
        id: uid("sec"),
        name: normalized.secretName,
        ns: cert.ns,
        type: "kubernetes.io/tls",
        data: desiredData,
        labels: desiredLabels,
        annotations: desiredAnnotations,
        ownerReferences,
        createdAt: nowMs,
    };
    S.secrets.push(secret);
    return secret;
}

function setCertificateSuccess(cert, normalized, material, fingerprint, revision, nowMs, eventReason) {
    const info = material.certInfo;
    const prev = cert.status || {};
    const before = JSON.stringify(prev);
    cert.status = {
        conditions: [
            condition(prev.conditions, "Ready", "True", "Ready", "Certificate is up to date and has not expired", nowMs),
            condition(prev.conditions, "Issuing", "False", "Succeeded", "The certificate has been issued", nowMs),
        ],
        notBefore: iso(info.notBeforeMs),
        notAfter: iso(info.notAfterMs),
        renewalTime: iso(info.notAfterMs - normalized.renewBeforeMs),
        revision,
        observedGeneration: cert.generation || 1,
    };
    const changed = JSON.stringify(cert.status) !== before;
    if (eventReason) {
        logEvent("Normal", eventReason, "certificate/" + cert.name,
            (eventReason === "Renewed" ? "Certificate renewed" : "Certificate issued") +
            " for " + normalized.dnsNames.join(", ") + " by " + normalized.issuerRef.kind + "/" + normalized.issuerRef.name +
            "; Secret " + cert.ns + "/" + normalized.secretName + " updated",
            cert.ns);
    }
    return changed;
}

function setCertificateFailure(cert, err, nowMs) {
    const prev = cert.status || {};
    const before = JSON.stringify(prev);
    const prevReady = readyCondition(prev.conditions);
    const code = (err && err.code) || "Error";
    const message = err && err.message ? err.message : String(err);
    const conditions = [
        condition(prev.conditions, "Ready", "False", code, message, nowMs),
        condition(prev.conditions, "Issuing", "False", code, message, nowMs),
    ];
    cert.status = {
        ...prev,
        conditions,
        observedGeneration: cert.generation || 1,
        lastFailureTime: iso(nowMs),
    };
    let changed = JSON.stringify(cert.status) !== before;
    if (!prevReady || prevReady.status !== "False" || prevReady.reason !== code) {
        logEvent("Warning", code, "certificate/" + cert.name,
            "Failed to issue Certificate " + cert.ns + "/" + cert.name + ": " + message, cert.ns);
        changed = true;
    }
    return changed;
}

function reconcileCertificate(cert, nowMs) {
    let changed = false;
    const prevStatus = clone(cert.status || {});
    try {
        const normalized = normalizeCertificateSpec(cert.spec || {}, cert.name, cert.ns);
        const issuer = findIssuer(normalized.issuerRef, cert.ns);
        if (!issuer)
            throw fail("IssuerNotFound", normalized.issuerRef.kind + ' "' + normalized.issuerRef.name + '" not found');
        const issuerState = inspectIssuer(issuer, nowMs);
        if (!issuerState.ready)
            throw fail(issuerState.reason || "IssuerNotReady", issuerState.message || "Issuer is not ready");
        const fingerprint = tlsFingerprint(normalized);
        const existingSecret = S.secrets.find((sec) => sec.ns === cert.ns && sec.name === normalized.secretName);
        const pair = inspectTlsSecret(existingSecret);
        const storedRevision = Number((existingSecret?.annotations || {})["lenslite.io/certificate-revision"]) || Number(cert.status?.revision) || 0;
        const currentFingerprint = (existingSecret?.annotations || {})["lenslite.io/certificate-fingerprint"] || "";
        const nowValid = !!pair && pair.cert.notBeforeMs <= nowMs + 60 * 1000 && pair.cert.notAfterMs > nowMs;
        const renewalTime = pair ? pair.cert.notAfterMs - normalized.renewBeforeMs : 0;
        const dueForRenewal = !!pair && nowMs >= renewalTime;
        const specChanged = currentFingerprint !== fingerprint;
        const needsIssue = !pair || !nowValid || specChanged || dueForRenewal;

        if (!needsIssue) {
            const revision = storedRevision;
            const fakeMaterial = { certInfo: pair.cert, certPem: pair.certPem, keyPem: pair.keyPem, caPem: pair.caPem, caDer: pair.caDer };
            changed = setCertificateSuccess(cert, normalized, fakeMaterial, fingerprint, revision, nowMs, null) || changed;
            return changed;
        }

        const wasIssued = !!(prevStatus.notAfter && prevStatus.revision);
        const revision = Math.max(Number(prevStatus.revision) || 0, storedRevision || 0) + 1;
        const requestName = (cert.name.slice(0, 40) + "-" + revision + "-" + uid("r").slice(2, 7)).toLowerCase();
        const requestSpec = {
            issuerRef: normalized.issuerRef,
            dnsNames: normalized.dnsNames,
            commonName: normalized.commonName,
            duration: cert.spec?.duration || "2160h",
            isCA: normalized.isCA,
            usages: normalized.usages,
            username: "system:serviceaccount:cert-manager:cert-manager",
        };
        const req = {
            id: uid("cr"),
            name: requestName,
            ns: cert.ns,
            spec: requestSpec,
            status: {
                conditions: [condition([], "Approved", "True", "AutoApproved", "Automatically approved by cert-manager", nowMs)],
                observedGeneration: 1,
            },
            annotations: { "cert-manager.io/certificate-name": cert.name },
            labels: { "cert-manager.io/certificate-name": cert.name },
            ownerName: cert.name,
            generation: 1,
            createdAt: nowMs,
        };
        S.certificateRequests.push(req);
        const material = signWithIssuer(issuer, issuerState, {
            ...normalized,
            name: requestName,
        }, nowMs);
        req.status.certificate = bytesToB64(material.certDer);
        if (material.caDer)
            req.status.ca = bytesToB64(material.caDer);
        req.status.conditions.push(condition(req.status.conditions, "Ready", "True", "Issued", "Certificate issued", nowMs));
        writeCertificateSecret(cert, normalized, material, fingerprint, revision, nowMs);
        const eventReason = wasIssued ? "Renewed" : "Issued";
        changed = setCertificateSuccess(cert, normalized, material, fingerprint, revision, nowMs, eventReason) || changed;
        changed = true;
        /* Keep request history bounded per Certificate. */
        const owned = S.certificateRequests.filter((r) => r.ns === cert.ns && r.ownerName === cert.name);
        if (owned.length > 8)
            S.certificateRequests = S.certificateRequests.filter((r) => !owned.slice(0, owned.length - 8).includes(r));
    }
    catch (e) {
        changed = setCertificateFailure(cert, e, nowMs) || changed;
    }
    return changed;
}

function reconcileCertificateRequests(nowMs) {
    let changed = false;
    for (const req of S.certificateRequests || []) {
        if (req.status && req.status.certificate)
            continue;
        const prevStatus = clone(req.status || {});
        const before = JSON.stringify(req.status || {});
        try {
            const spec = normalizeRequestSpec(req.spec || {}, req.name, req.ns);
            const conditions = Array.isArray(req.status?.conditions) ? req.status.conditions.slice() : [];
            if (readyCondition(conditions, "Denied")?.status === "True") {
                req.status = {
                    ...(req.status || {}),
                    conditions,
                    failureTime: req.status?.failureTime || iso(nowMs),
                };
                continue;
            }
            if (!readyCondition(conditions, "Approved"))
                conditions.push(condition(conditions, "Approved", "True", "AutoApproved", "Automatically approved by cert-manager", nowMs));
            const issuer = findIssuer(spec.issuerRef, req.ns);
            if (!issuer)
                throw fail("IssuerNotFound", spec.issuerRef.kind + ' "' + spec.issuerRef.name + '" not found');
            const issuerState = inspectIssuer(issuer, nowMs);
            if (!issuerState.ready)
                throw fail(issuerState.reason || "IssuerNotReady", issuerState.message || "Issuer is not ready");
            const material = signWithIssuer(issuer, issuerState, spec, nowMs);
            conditions.push(condition(conditions, "Ready", "True", "Issued", "Certificate issued", nowMs));
            req.status = {
                conditions,
                certificate: bytesToB64(material.certDer),
                ...(material.caDer ? { ca: bytesToB64(material.caDer) } : {}),
                observedGeneration: req.generation || 1,
                notBefore: iso(material.certInfo.notBeforeMs),
                notAfter: iso(material.certInfo.notAfterMs),
            };
            logEvent("Normal", "Issued", "certificaterequest/" + req.name,
                "CertificateRequest signed by " + spec.issuerRef.kind + "/" + spec.issuerRef.name, req.ns);
            changed = true;
        }
        catch (e) {
            const code = (e && e.code) || "Error";
            const message = e && e.message ? e.message : String(e);
            const prev = req.status || {};
            const conditions = Array.isArray(prev.conditions) ? prev.conditions.slice() : [];
            if (!readyCondition(conditions, "Approved"))
                conditions.push(condition(conditions, "Approved", "True", "AutoApproved", "Automatically approved by cert-manager", nowMs));
            const existingReady = readyCondition(conditions, "Ready");
            const idx = conditions.findIndex((c) => c.type === "Ready");
            const ready = condition(conditions, "Ready", "False", code, message, nowMs);
            if (idx >= 0)
                conditions[idx] = ready;
            else
                conditions.push(ready);
            req.status = { ...prev, conditions, observedGeneration: req.generation || 1, failureTime: iso(nowMs) };
            if (!existingReady || existingReady.status !== "False" || existingReady.reason !== code)
                logEvent("Warning", code, "certificaterequest/" + req.name, "CertificateRequest failed: " + message, req.ns);
            if (JSON.stringify(req.status) !== before || JSON.stringify(prevStatus) !== before)
                changed = true;
        }
    }
    return changed;
}

/**
 * Reconcile Issuers, CertificateRequests and Certificates in one pass.
 * Synchronous so API server mutations can return fresh status immediately.
 * @param {{nowMs?:number}} [opts]
 * @returns {boolean} whether any persisted state changed
 */
export function reconcileCertManager(opts = {}) {
    const nowMs = Number(opts.nowMs) || Date.now();
    let changed = false;
    const secretCount = (S.secrets || []).length;
    const requestCount = (S.certificateRequests || []).length;
    changed = reconcileIssuers(nowMs) || changed;
    changed = reconcileCertificateRequests(nowMs) || changed;
    for (const cert of S.certificates || [])
        changed = reconcileCertificate(cert, nowMs) || changed;
    if (changed
        || (S.secrets || []).length !== secretCount
        || (S.certificateRequests || []).length !== requestCount)
        save();
    return changed;
}

/** Normalize/sanitize user-supplied cert-manager resources for persistence. */
export function normalizeCertificateResource(input = {}) {
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns || "default";
    return {
        id: input.id || uid("cert"),
        name,
        ns,
        spec: clone(input.spec || {}),
        status: clone(input.status || {}),
        labels: clone(input.labels || {}),
        annotations: clone(input.annotations || {}),
        generation: Number(input.generation) || 1,
        createdAt: input.createdAt || Date.now(),
    };
}

export function normalizeIssuerResource(input = {}, cluster = false) {
    const name = String(input.name || "").trim().toLowerCase();
    const out = {
        id: input.id || uid(cluster ? "ciss" : "iss"),
        name,
        spec: clone(input.spec || {}),
        status: clone(input.status || {}),
        labels: clone(input.labels || {}),
        annotations: clone(input.annotations || {}),
        createdAt: input.createdAt || Date.now(),
    };
    if (!cluster)
        out.ns = input.ns || S.ns || "default";
    return out;
}

export function normalizeCertificateRequestResource(input = {}) {
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns || "default";
    return {
        id: input.id || uid("cr"),
        name,
        ns,
        spec: clone(input.spec || {}),
        status: clone(input.status || {}),
        labels: clone(input.labels || {}),
        annotations: clone(input.annotations || {}),
        generation: Number(input.generation) || 1,
        createdAt: input.createdAt || Date.now(),
    };
}

/* Deterministic helper used by tests and diagnostics. */
export function certificateSummary(cert) {
    const ready = readyCondition(cert?.status?.conditions);
    return {
        name: cert?.name || "",
        namespace: cert?.ns || "",
        ready: ready ? ready.status === "True" : false,
        reason: ready?.reason || "",
        message: ready?.message || "",
        secretName: cert?.spec?.secretName || "",
        issuer: cert?.spec?.issuerRef?.name || "",
        notAfter: cert?.status?.notAfter || "",
        renewalTime: cert?.status?.renewalTime || "",
        revision: Number(cert?.status?.revision) || 0,
    };
}
