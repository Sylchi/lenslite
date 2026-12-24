package dev.lenslite.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;

/**
 * Configurable Android APK updater: reads a JSON manifest, downloads the APK,
 * verifies its SHA-256 and hands it to the system package installer.
 *
 * Manifest shape:
 * { "versionCode": 2, "versionName": "2.1.1", "apkUrl": "https://…/app.apk",
 *   "sha256": "…", "notes": "…", "mandatory": false }
 */
final class AppUpdater {
    static final String PREFS_NAME = "lenslite_updater";
    static final String PREF_MANIFEST = "manifest_url";
    static final String PREF_AUTO = "auto_check";
    static final String PREF_INTERVAL = "check_interval_hours";
    static final String PREF_CHANNEL = "channel";
    static final String PREF_LAST_CHECK = "last_checked_at";

    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 25000;
    private static final int MAX_MANIFEST_BYTES = 256 * 1024;
    private static final long MAX_APK_BYTES = 200L * 1024L * 1024L;
    private static final int MAX_REDIRECTS = 5;

    private AppUpdater() {
    }

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    static String defaultManifestUrl() {
        String base = BuildConfig.LENSLITE_URL == null ? "" : BuildConfig.LENSLITE_URL.trim();
        while (base.endsWith("/"))
            base = base.substring(0, base.length() - 1);
        return base + "/updates/android.json";
    }

    static JSONObject configJson(Context context) throws Exception {
        SharedPreferences p = prefs(context);
        JSONObject cfg = new JSONObject();
        String manifest = p.getString(PREF_MANIFEST, null);
        if (manifest == null || manifest.trim().isEmpty())
            manifest = defaultManifestUrl();
        cfg.put("manifestUrl", manifest);
        cfg.put("autoCheck", p.getBoolean(PREF_AUTO, true));
        cfg.put("checkIntervalHours", Math.max(1, Math.min(168, p.getInt(PREF_INTERVAL, 12))));
        cfg.put("channel", p.getString(PREF_CHANNEL, "stable"));
        cfg.put("lastCheckedAt", p.getLong(PREF_LAST_CHECK, 0L));
        return cfg;
    }

    static JSONObject infoJson(Context context) throws Exception {
        JSONObject info = new JSONObject();
        info.put("versionCode", BuildConfig.VERSION_CODE);
        info.put("versionName", BuildConfig.VERSION_NAME);
        info.put("packageName", context.getPackageName());
        info.put("sdkInt", android.os.Build.VERSION.SDK_INT);
        info.put("canInstall", canInstallPackages(context));
        info.put("manifestUrl", defaultManifestUrl());
        return info;
    }

    /** Handle the updaterConfig bridge action (get or set). */
    static JSONObject handleConfig(Context context, JSONObject args) throws Exception {
        String action = args.optString("action", "get").trim().toLowerCase(Locale.US);
        if ("set".equals(action)) {
            SharedPreferences.Editor edit = prefs(context).edit();
            if (args.has("manifestUrl")) {
                String url = args.optString("manifestUrl", "").trim();
                if (url.length() > 600)
                    url = url.substring(0, 600);
                edit.putString(PREF_MANIFEST, url);
            }
            if (args.has("autoCheck"))
                edit.putBoolean(PREF_AUTO, args.optBoolean("autoCheck", true));
            if (args.has("checkIntervalHours")) {
                int hours = args.optInt("checkIntervalHours", 12);
                edit.putInt(PREF_INTERVAL, Math.max(1, Math.min(168, hours)));
            }
            if (args.has("channel")) {
                String channel = args.optString("channel", "stable").trim();
                if (channel.isEmpty())
                    channel = "stable";
                if (channel.length() > 32)
                    channel = channel.substring(0, 32);
                edit.putString(PREF_CHANNEL, channel);
            }
            edit.apply();
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("config", configJson(context));
        out.put("info", infoJson(context));
        return out;
    }

    /** Fetch a manifest and report whether it is newer than the installed app. */
    static JSONObject checkForUpdate(Context context, String manifestUrl) throws Exception {
        String url = manifestUrl == null ? "" : manifestUrl.trim();
        if (url.isEmpty())
            url = defaultManifestUrl();
        validateHttpUrl(url, "Update manifest URL");
        FetchResult fetched = fetchJson(url);
        JSONObject manifest = fetched.json;
        if (manifest.has("latest") && manifest.optJSONObject("latest") != null
                && !manifest.has("versionCode") && !manifest.has("versionName")) {
            manifest = manifest.optJSONObject("latest");
        }
        int versionCode = manifest.optInt("versionCode", 0);
        String versionName = manifest.optString("versionName", manifest.optString("version", "")).trim();
        if (versionCode <= 0 && versionName.isEmpty())
            throw new IllegalArgumentException("Update manifest needs versionCode or versionName");
        String apkUrl = manifest.optString("apkUrl", manifest.optString("url", "")).trim();
        if (!apkUrl.isEmpty()) {
            URL resolved = new URL(new URL(fetched.finalUrl), apkUrl);
            validateHttpUrl(resolved.toString(), "Update apkUrl");
            apkUrl = resolved.toString();
        }
        String sha256 = normalizeSha(manifest.optString("sha256", ""));
        String notes = manifest.optString("notes", manifest.optString("changelog", ""));
        if (notes.length() > 4000)
            notes = notes.substring(0, 4000);

        JSONObject normalized = new JSONObject();
        normalized.put("versionCode", Math.max(0, versionCode));
        normalized.put("versionName", versionName);
        normalized.put("apkUrl", apkUrl);
        normalized.put("sha256", sha256);
        normalized.put("notes", notes);
        normalized.put("mandatory", manifest.optBoolean("mandatory", false));
        normalized.put("publishedAt", manifest.optLong("publishedAt", 0L));
        normalized.put("size", Math.max(0L, manifest.optLong("size", 0L)));
        normalized.put("manifestUrl", url);

        boolean newer;
        if (versionCode > 0) {
            newer = versionCode > BuildConfig.VERSION_CODE;
        } else {
            newer = compareVersionNames(versionName, BuildConfig.VERSION_NAME) > 0;
        }

        SharedPreferences.Editor edit = prefs(context).edit();
        edit.putLong(PREF_LAST_CHECK, System.currentTimeMillis());
        edit.apply();

        JSONObject current = new JSONObject();
        current.put("versionCode", BuildConfig.VERSION_CODE);
        current.put("versionName", BuildConfig.VERSION_NAME);
        current.put("packageName", context.getPackageName());
        current.put("sdkInt", android.os.Build.VERSION.SDK_INT);

        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("available", newer);
        out.put("manifest", normalized);
        out.put("current", current);
        return out;
    }

    /** Download the APK from update.apkUrl to cache and verify SHA-256 when provided. */
    static JSONObject downloadApk(Context context, JSONObject update) throws Exception {
        if (update == null)
            throw new IllegalArgumentException("Missing update manifest");
        String apkUrl = update.optString("apkUrl", "").trim();
        if (apkUrl.isEmpty())
            throw new IllegalArgumentException("Update manifest has no apkUrl");
        validateHttpUrl(apkUrl, "Update apkUrl");
        String expectedSha = normalizeSha(update.optString("sha256", ""));
        int versionCode = update.optInt("versionCode", 0);
        if (versionCode > 0 && versionCode <= BuildConfig.VERSION_CODE)
            throw new IllegalStateException("This update is not newer than the installed app");

        File dir = new File(context.getCacheDir(), "updates");
        if (!dir.exists() && !dir.mkdirs())
            throw new IOException("Could not create update cache directory");
        File target = new File(dir, "lenslite-update.apk");
        File part = new File(dir, "lenslite-update.apk.part");
        if (part.exists() && !part.delete())
            throw new IOException("Could not clear previous partial download");

        URL current = new URL(apkUrl);
        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
            HttpURLConnection conn = (HttpURLConnection) current.openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept", "application/vnd.android.package-archive,application/octet-stream,*/*");
            conn.setRequestProperty("User-Agent", "LensLiteUpdater/" + BuildConfig.VERSION_NAME);
            try {
                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.trim().isEmpty())
                        throw new IOException("APK redirect had no Location header");
                    URL next = new URL(current, location.trim());
                    validateHttpUrl(next.toString(), "APK redirect");
                    current = next;
                    continue;
                }
                if (code < 200 || code >= 300)
                    throw new IOException("APK download returned HTTP " + code);
                long declared = conn.getContentLengthLong();
                if (declared > MAX_APK_BYTES)
                    throw new IOException("APK is larger than the 200 MB limit");
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long total = 0;
                try (InputStream in = conn.getInputStream();
                     FileOutputStream out = new FileOutputStream(part)) {
                    byte[] buffer = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buffer)) != -1) {
                        total += n;
                        if (total > MAX_APK_BYTES)
                            throw new IOException("APK is larger than the 200 MB limit");
                        out.write(buffer, 0, n);
                        digest.update(buffer, 0, n);
                    }
                    out.flush();
                }
                if (total <= 0)
                    throw new IOException("Downloaded APK is empty");
                String actualSha = hex(digest.digest());
                if (!expectedSha.isEmpty() && !expectedSha.equalsIgnoreCase(actualSha)) {
                    //noinspection ResultOfMethodCallIgnored
                    part.delete();
                    throw new IOException("APK SHA-256 mismatch — download rejected");
                }
                if (target.exists() && !target.delete())
                    throw new IOException("Could not replace previous APK");
                if (!part.renameTo(target))
                    throw new IOException("Could not finalize downloaded APK");
                //noinspection ResultOfMethodCallIgnored
                target.setReadable(true, false);

                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("started", false);
                out.put("file", target.getAbsolutePath());
                out.put("size", total);
                out.put("sha256", actualSha);
                out.put("versionName", update.optString("versionName", ""));
                out.put("versionCode", versionCode);
                return out;
            } finally {
                conn.disconnect();
            }
        }
        //noinspection ResultOfMethodCallIgnored
        part.delete();
        throw new IOException("Too many redirects while downloading APK");
    }

    static boolean canInstallPackages(Context context) {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            return context.getPackageManager().canRequestPackageInstalls();
        }
        return true;
    }

    private static final class FetchResult {
        final JSONObject json;
        final String finalUrl;

        FetchResult(JSONObject json, String finalUrl) {
            this.json = json;
            this.finalUrl = finalUrl;
        }
    }

    private static FetchResult fetchJson(String urlStr) throws Exception {
        URL current = new URL(urlStr);
        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
            HttpURLConnection conn = (HttpURLConnection) current.openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("User-Agent", "LensLiteUpdater/" + BuildConfig.VERSION_NAME);
            try {
                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.trim().isEmpty())
                        throw new IOException("Update manifest redirect had no Location header");
                    URL next = new URL(current, location.trim());
                    validateHttpUrl(next.toString(), "Update manifest redirect");
                    current = next;
                    continue;
                }
                if (code < 200 || code >= 300)
                    throw new IOException("Update manifest returned HTTP " + code);
                byte[] data = readLimited(conn.getInputStream(), MAX_MANIFEST_BYTES, "Update manifest is too large");
                String text = new String(data, StandardCharsets.UTF_8);
                return new FetchResult(new JSONObject(text), current.toString());
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("Too many redirects while fetching update manifest");
    }

    private static byte[] readLimited(InputStream stream, int maxBytes, String tooLargeMessage) throws IOException {
        try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            int total = 0;
            int n;
            while ((n = in.read(buffer)) != -1) {
                total += n;
                if (total > maxBytes)
                    throw new IOException(tooLargeMessage);
                out.write(buffer, 0, n);
            }
            return out.toByteArray();
        }
    }

    private static void validateHttpUrl(String value, String label) throws IOException {
        URL u;
        try {
            u = new URL(value);
        } catch (Exception e) {
            throw new IOException(label + " is invalid");
        }
        String protocol = u.getProtocol() == null ? "" : u.getProtocol().toLowerCase(Locale.US);
        if (!"https".equals(protocol) && !"http".equals(protocol))
            throw new IOException(label + " must use http or https");
        if (u.getHost() == null || u.getHost().trim().isEmpty())
            throw new IOException(label + " has no host");
    }

    static String normalizeSha(String value) {
        String s = value == null ? "" : value.trim().toLowerCase(Locale.US);
        if (s.startsWith("sha256:"))
            s = s.substring("sha256:".length());
        if (s.isEmpty())
            return "";
        if (!s.matches("[0-9a-f]{64}"))
            throw new IllegalArgumentException("sha256 must be 64 hex characters");
        return s;
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes)
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        return sb.toString();
    }

    private static int compareVersionNames(String a, String b) {
        String[] ap = (a == null ? "" : a).replaceFirst("^[vV]", "").split("[.+-]");
        String[] bp = (b == null ? "" : b).replaceFirst("^[vV]", "").split("[.+-]");
        int len = Math.max(Math.max(ap.length, bp.length), 3);
        for (int i = 0; i < len; i++) {
            int av = parseIntSafe(i < ap.length ? ap[i] : "0");
            int bv = parseIntSafe(i < bp.length ? bp[i] : "0");
            if (av != bv)
                return av > bv ? 1 : -1;
        }
        return 0;
    }

    private static int parseIntSafe(String value) {
        try {
            return Integer.parseInt(value.trim());
        } catch (Exception e) {
            return 0;
        }
    }
}
