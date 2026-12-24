package dev.lenslite.app;

import android.content.Context;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;

/**
 * Fixed Android device identity backed by a non-exportable P-256 key in
 * Android Keystore. The private key is generated once and never leaves the
 * Keystore; only the canonical uncompressed public point and signatures are
 * exposed to the WebView bridge. Existing LL1. invite/join/accept messages use
 * raw 64-byte r||s ECDSA signatures, so DER signatures from JCA are converted
 * to P1363 before base64url encoding.
 */
final class DeviceIdentityManager {
    static final String KEY_ALIAS = "lenslite-device-identity-v1";
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final byte[] SELF_TEST = "lenslite-device-identity-selftest-v1"
            .getBytes(StandardCharsets.UTF_8);
    private static final Object LOCK = new Object();

    private static volatile Identity cached;

    static final class Identity {
        final String deviceId;
        final String pubB64;
        final String securityLevel;

        Identity(String deviceId, String pubB64, String securityLevel) {
            this.deviceId = deviceId;
            this.pubB64 = pubB64;
            this.securityLevel = securityLevel;
        }
    }

    private DeviceIdentityManager() {
    }

    static Identity getIdentity(Context context) throws Exception {
        Identity current = cached;
        if (current != null)
            return current;
        synchronized (LOCK) {
            if (cached != null)
                return cached;
            Identity loaded = loadOrCreate(context.getApplicationContext());
            cached = loaded;
            return loaded;
        }
    }

    static String sign(Context context, String message) throws Exception {
        if (message == null)
            throw new IllegalArgumentException("message is required");
        synchronized (LOCK) {
            // Make sure the fixed key exists before asking Keystore to sign.
            getIdentity(context);
            KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
            keyStore.load(null);
            PrivateKey privateKey = (PrivateKey) keyStore.getKey(KEY_ALIAS, null);
            if (privateKey == null)
                throw new IllegalStateException("Android Keystore identity key is unavailable");
            Signature signer = Signature.getInstance("SHA256withECDSA");
            signer.initSign(privateKey);
            signer.update(message.getBytes(StandardCharsets.UTF_8));
            byte[] der = signer.sign();
            byte[] raw = derToP1363(der);
            return b64url(raw);
        }
    }

    private static Identity loadOrCreate(Context context) throws Exception {
        try {
            KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
            keyStore.load(null);
            if (!keyStore.containsAlias(KEY_ALIAS))
                createKey(keyStore);
            keyStore.load(null);
            Certificate certificate = keyStore.getCertificate(KEY_ALIAS);
            if (!(certificate instanceof X509Certificate))
                throw new IllegalStateException("Keystore entry has no certificate");
            PublicKey publicKey = certificate.getPublicKey();
            if (!(publicKey instanceof ECPublicKey))
                throw new IllegalStateException("Keystore identity is not an EC P-256 key");
            PrivateKey privateKey = (PrivateKey) keyStore.getKey(KEY_ALIAS, null);
            if (privateKey == null)
                throw new IllegalStateException("Keystore identity has no private key");
            // Confirm the key pair is usable (and not invalidated) before the
            // web layer advertises this identity to peers.
            verifyPair(privateKey, publicKey);
            byte[] rawPublic = uncompressedPoint((ECPublicKey) publicKey);
            String pubB64 = b64url(rawPublic);
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(rawPublic);
            String deviceId = "dev_" + b64url(Arrays.copyOf(digest, 9));
            return new Identity(deviceId, pubB64, querySecurityLevel(privateKey));
        } catch (Exception e) {
            throw new Exception("Could not load or create Android Keystore identity: "
                    + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()), e);
        }
    }

    private static void createKey(KeyStore keyStore) throws Exception {
        try {
            generateKeyPair(true);
        } catch (Exception strongBoxFailure) {
            keyStore.load(null);
            if (!keyStore.containsAlias(KEY_ALIAS))
                generateKeyPair(false);
        }
    }

    private static void generateKeyPair(boolean strongBox) throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_EC, KEYSTORE);
        KeyGenParameterSpec.Builder builder = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                // The key signs peer challenges from the WebView without a
                // separate Keystore biometric gate. The shell unlocks
                // privileged actions through BiometricPrompt or explicit
                // device approval (compatible with devices whose screen lock
                // or biometric enrollment changes over time).
                .setUserAuthenticationRequired(false)
                .setInvalidatedByBiometricEnrollment(false);
        if (strongBox)
            builder.setIsStrongBoxBacked(true);
        generator.initialize(builder.build());
        generator.generateKeyPair();
    }

    private static void verifyPair(PrivateKey privateKey, PublicKey publicKey) throws Exception {
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(privateKey);
        signer.update(SELF_TEST);
        byte[] signature = signer.sign();
        Signature verifier = Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(publicKey);
        verifier.update(SELF_TEST);
        if (!verifier.verify(signature))
            throw new IllegalStateException("Keystore self-test signature did not verify");
    }

    private static byte[] uncompressedPoint(ECPublicKey publicKey) {
        byte[] x = fixedLength32(publicKey.getW().getAffineX());
        byte[] y = fixedLength32(publicKey.getW().getAffineY());
        byte[] raw = new byte[65];
        raw[0] = 0x04;
        System.arraycopy(x, 0, raw, 1, 32);
        System.arraycopy(y, 0, raw, 33, 32);
        return raw;
    }

    private static byte[] fixedLength32(BigInteger value) {
        byte[] bytes = value.toByteArray();
        byte[] out = new byte[32];
        int copy = Math.min(bytes.length, 32);
        System.arraycopy(bytes, bytes.length - copy, out, 32 - copy, copy);
        return out;
    }

    /** Convert ASN.1 DER SEQUENCE { INTEGER r, INTEGER s } to 64-byte r||s. */
    static byte[] derToP1363(byte[] der) throws Exception {
        if (der == null || der.length == 0)
            throw new IllegalArgumentException("Empty ECDSA signature");
        if (der.length == 64 && (der[0] & 0xff) != 0x30)
            return der;
        try {
            int[] pos = {0};
            if ((der[pos[0]++] & 0xff) != 0x30)
                throw new IllegalArgumentException("ECDSA signature is not a DER sequence");
            int seqLen = readLength(der, pos);
            if (seqLen < 0 || pos[0] + seqLen > der.length)
                throw new IllegalArgumentException("Truncated DER sequence");
            int seqEnd = pos[0] + seqLen;
            byte[] r = readInteger(der, pos);
            byte[] s = readInteger(der, pos);
            if (pos[0] != seqEnd)
                throw new IllegalArgumentException("Unexpected trailing DER data");
            if (r.length > 32 || s.length > 32)
                throw new IllegalArgumentException("ECDSA scalar is larger than P-256");
            byte[] out = new byte[64];
            System.arraycopy(r, 0, out, 32 - r.length, r.length);
            System.arraycopy(s, 0, out, 64 - s.length, s.length);
            return out;
        } catch (Exception e) {
            if (der.length == 64)
                return der;
            throw e;
        }
    }

    private static int readLength(byte[] der, int[] pos) {
        if (pos[0] >= der.length)
            throw new IllegalArgumentException("Missing DER length");
        int first = der[pos[0]++] & 0xff;
        if ((first & 0x80) == 0)
            return first;
        int count = first & 0x7f;
        if (count == 0 || count > 4 || pos[0] + count > der.length)
            throw new IllegalArgumentException("Invalid DER length");
        int length = 0;
        for (int i = 0; i < count; i++)
            length = (length << 8) | (der[pos[0]++] & 0xff);
        return length;
    }

    private static byte[] readInteger(byte[] der, int[] pos) {
        if (pos[0] >= der.length || (der[pos[0]++] & 0xff) != 0x02)
            throw new IllegalArgumentException("Expected DER INTEGER");
        int length = readLength(der, pos);
        if (length <= 0 || pos[0] + length > der.length)
            throw new IllegalArgumentException("Invalid DER INTEGER length");
        int start = pos[0];
        int end = start + length;
        pos[0] = end;
        while (start < end - 1 && der[start] == 0)
            start++;
        if (start < end && (der[start] & 0x80) != 0)
            throw new IllegalArgumentException("Negative DER INTEGER");
        return Arrays.copyOfRange(der, start, end);
    }

    private static String querySecurityLevel(PrivateKey privateKey) {
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                KeyFactory factory = KeyFactory.getInstance(privateKey.getAlgorithm(), KEYSTORE);
                KeyInfo info = factory.getKeySpec(privateKey, KeyInfo.class);
                int level = info.getSecurityLevel();
                if (level == KeyProperties.SECURITY_LEVEL_STRONGBOX)
                    return "StrongBox";
                if (level == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT)
                    return "TEE";
                if (level == KeyProperties.SECURITY_LEVEL_SOFTWARE)
                    return "Software Keystore";
                return "Secure Keystore";
            }
            KeyFactory factory = KeyFactory.getInstance(privateKey.getAlgorithm(), KEYSTORE);
            KeyInfo info = factory.getKeySpec(privateKey, KeyInfo.class);
            return info.isInsideSecureHardware() ? "TEE" : "Software Keystore";
        } catch (Throwable ignored) {
            return "Android Keystore";
        }
    }

    private static String b64url(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }
}
