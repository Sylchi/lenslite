package dev.lenslite.app;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Native LensLite shell: loads the LensLite web console in a WebView and
 * bridges device identity (Android Keystore), BiometricPrompt with device
 * credential fallback, Android share/clipboard, SAF file pick/save and invite
 * deeplinks. All invite/relay formats stay compatible with the browser bundle.
 */
public class MainActivity extends AppCompatActivity {
    private static final String BRIDGE_NAME = "LensLiteAndroidRaw";
    private static final String PREFS_NAME = "lenslite_native";
    private static final String PREF_DEVICE_NAME = "device_name";
    private static final long MAX_PICK_BYTES = 64L * 1024L * 1024L;
    private static final Pattern JOIN_CODE = Pattern.compile("LL1\\.[A-Za-z0-9_-]+");
    private static final Pattern URL_PATTERN = Pattern.compile("https?://[^\\s<>\"']+");
    private static final UUID BT_INVITE_UUID = UUID.fromString("6f1d8e2a-7b4c-4e1a-9f30-6c2f4b9a8d11");
    private static final int BT_MAX_CODE_CHARS = 32768;
    private static final long BT_ACCEPT_TIMEOUT_MS = 5 * 60 * 1000L;
    private static final long BT_READ_TIMEOUT_MS = 4 * 60 * 1000L;
    private static final long BT_CONNECT_TIMEOUT_MS = 60 * 1000L;

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService btExecutor = Executors.newCachedThreadPool();
    private final ScheduledThreadPoolExecutor btScheduler = new ScheduledThreadPoolExecutor(2);
    private final Map<String, BtSession> btSessions = new ConcurrentHashMap<>();
    private final Object btStateLock = new Object();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private WebView webView;
    private FrameLayout rootView;
    private boolean pageLoaded = false;
    private String pendingJoinCode = null;
    private DeviceStorage deviceStorage;

    private PendingSave pendingSave = null;
    private PendingPick pendingPick = null;
    private PendingStorageRoot pendingStorageRoot = null;
    private ValueCallback<Uri[]> pendingFileChooser = null;
    private String pendingBiometricId = null;
    private PendingInstall pendingInstall = null;
    private PendingBt pendingBt = null;
    private volatile BluetoothServerSocket btHostServer = null;
    private volatile BluetoothSocket btHostPendingSocket = null;
    private volatile BluetoothSocket btJoinPendingSocket = null;
    private volatile boolean btHostActive = false;
    private volatile boolean btJoinActive = false;
    private String activeScanId = null;
    private BroadcastReceiver btScanReceiver = null;
    private BluetoothAdapter btScanAdapter = null;
    private Map<String, JSONObject> btScanDevices = null;
    private Runnable btScanTimeout = null;
    private long btSessionSeq = 0;

    private final ActivityResultLauncher<Intent> saveFileLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::onSaveFileResult);
    private final ActivityResultLauncher<Intent> pickFileLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::onPickFileResult);
    private final ActivityResultLauncher<Intent> storageRootLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::onStorageRootResult);
    private final ActivityResultLauncher<Intent> webFileChooserLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::onWebFileChooserResult);
    private final ActivityResultLauncher<Intent> installPermissionLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::onInstallPermissionResult);
    private final ActivityResultLauncher<String[]> btPermissionLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestMultiplePermissions(), this::onBluetoothPermissionResult);
    private final ActivityResultLauncher<Intent> btEnableLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::onBluetoothEnableResult);
    private final ActivityResultLauncher<Intent> btDiscoverableLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::onBluetoothDiscoverableResult);

    private static final class PendingSave {
        final String id;
        final String name;
        final String mime;
        final byte[] data;

        PendingSave(String id, String name, String mime, byte[] data) {
            this.id = id;
            this.name = name;
            this.mime = mime;
            this.data = data;
        }
    }

    private static final class PendingPick {
        final String id;

        PendingPick(String id) {
            this.id = id;
        }
    }

    private static final class PendingStorageRoot {
        final String id;

        PendingStorageRoot(String id) {
            this.id = id;
        }
    }

    private static final class PendingInstall {
        final String id;
        final File apk;
        final JSONObject out;

        PendingInstall(String id, File apk, JSONObject out) {
            this.id = id;
            this.apk = apk;
            this.out = out;
        }
    }

    private static final class PendingBt {
        final String id;
        final String purpose;
        final JSONObject args;
        BluetoothAdapter adapter;
        boolean discoverableGranted = false;

        PendingBt(String id, String purpose, JSONObject args) {
            this.id = id;
            this.purpose = purpose;
            this.args = args;
        }
    }

    private static final class BtSession {
        final String id;
        final String role;
        final BluetoothSocket socket;
        final BufferedReader reader;
        final BufferedWriter writer;
        boolean closed = false;

        BtSession(String id, String role, BluetoothSocket socket, BufferedReader reader, BufferedWriter writer) {
            this.id = id;
            this.role = role;
            this.socket = socket;
            this.reader = reader;
            this.writer = writer;
        }

        void close() {
            if (closed)
                return;
            closed = true;
            closeQuietly(socket);
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);

        rootView = new FrameLayout(this);
        rootView.setBackgroundColor(Color.parseColor("#0b0d10"));
        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0b0d10"));
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        rootView.addView(webView);
        setContentView(rootView);

        ViewCompat.setOnApplyWindowInsetsListener(rootView, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            view.setPadding(0, bars.top, 0, Math.max(bars.bottom, ime.bottom));
            return insets;
        });

        deviceStorage = new DeviceStorage(this);
        setupWebView();

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
            }
        });

        webView.loadUrl(initialUrlFromIntent(getIntent()));
    }

    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUserAgentString(settings.getUserAgentString() + " LensLiteAndroid/" + BuildConfig.VERSION_NAME);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new NativeBridge(this), BRIDGE_NAME);
        if (BuildConfig.DEBUG)
            WebView.setWebContentsDebuggingEnabled(true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleNavigation(Uri.parse(url));
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                pageLoaded = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageLoaded = true;
                if (pendingJoinCode != null) {
                    String code = pendingJoinCode;
                    pendingJoinCode = null;
                    injectJoinCode(code);
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback,
                                             FileChooserParams fileChooserParams) {
                return launchWebFileChooser(filePathCallback, fileChooserParams);
            }
        });
    }

    private boolean handleNavigation(Uri uri) {
        if (uri == null)
            return true;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
        if ("http".equals(scheme) || "https".equals(scheme)) {
            if (isAppHost(uri.getHost()))
                return false;
            openExternal(uri);
            return true;
        }
        if ("lenslite".equals(scheme)) {
            String code = extractJoinCode(uri);
            if (code != null)
                deliverJoinCode(code);
            return true;
        }
        if ("mailto".equals(scheme) || "tel".equals(scheme) || "sms".equals(scheme)) {
            openExternal(uri);
            return true;
        }
        return true;
    }

    private void openExternal(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            toast("No app can open this link");
        } catch (Exception e) {
            toast("Could not open link: " + safeMessage(e));
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent == null)
            return;
        String action = intent.getAction();
        if (Intent.ACTION_VIEW.equals(action)) {
            Uri data = intent.getData();
            String code = extractJoinCode(data);
            if (code != null)
                deliverJoinCode(code);
            else if (data != null && isAppHost(data.getHost()))
                webView.loadUrl(data.toString());
            return;
        }
        if (Intent.ACTION_SEND.equals(action)) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            String code = findJoinCode(text);
            if (code != null) {
                deliverJoinCode(code);
                return;
            }
            String url = findLensLiteUrl(text);
            if (url != null) {
                webView.loadUrl(url);
                return;
            }
            toast("No Vision invite code found in the shared text");
        }
    }

    private void deliverJoinCode(String code) {
        if (code == null || code.trim().isEmpty())
            return;
        if (!pageLoaded || webView == null) {
            pendingJoinCode = code;
            return;
        }
        injectJoinCode(code);
    }

    private void injectJoinCode(String code) {
        if (webView == null)
            return;
        String script = "(function(){try{var c=" + JSONObject.quote(code) + ";"
                + "location.hash='#join='+encodeURIComponent(c);"
                + "window.dispatchEvent(new Event('lenslite-join'));"
                + "}catch(e){}})();";
        webView.evaluateJavascript(script, null);
    }

    private String initialUrlFromIntent(Intent intent) {
        String base = BuildConfig.LENSLITE_URL;
        if (intent == null)
            return base;
        String action = intent.getAction();
        if (Intent.ACTION_VIEW.equals(action)) {
            Uri data = intent.getData();
            if (data != null) {
                String code = extractJoinCode(data);
                if (code != null)
                    return joinUrl(code);
                String scheme = data.getScheme() == null ? "" : data.getScheme().toLowerCase(Locale.US);
                if (("http".equals(scheme) || "https".equals(scheme)) && isAppHost(data.getHost()))
                    return data.toString();
            }
            return base;
        }
        if (Intent.ACTION_SEND.equals(action)) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            String code = findJoinCode(text);
            if (code != null)
                return joinUrl(code);
            String url = findLensLiteUrl(text);
            if (url != null)
                return url;
        }
        return base;
    }

    private String joinUrl(String code) {
        return BuildConfig.LENSLITE_URL + "#join=" + Uri.encode(code);
    }

    private static boolean isAppHost(String host) {
        if (host == null)
            return false;
        String configured = Uri.parse(BuildConfig.LENSLITE_URL).getHost();
        return configured != null && configured.equalsIgnoreCase(host);
    }

    private static String extractJoinCode(Uri uri) {
        if (uri == null)
            return null;
        try {
            String code = uri.getQueryParameter("code");
            if (isJoinCode(code))
                return code.trim();
            code = uri.getQueryParameter("join");
            if (isJoinCode(code))
                return code.trim();
        } catch (Exception ignored) {
            /* fall through to path/fragment/text scanning */
        }
        String fragment = uri.getFragment();
        if (fragment != null) {
            String fromFragment = findJoinCode(fragment);
            if (fromFragment != null)
                return fromFragment;
        }
        String decodedFragment = uri.getEncodedFragment();
        if (decodedFragment != null) {
            String fromEncodedFragment = findJoinCode(decodedFragment);
            if (fromEncodedFragment != null)
                return fromEncodedFragment;
        }
        String lastSegment = uri.getLastPathSegment();
        if (isJoinCode(lastSegment))
            return lastSegment.trim();
        return findJoinCode(uri.toString());
    }

    private static boolean isJoinCode(String value) {
        if (value == null)
            return false;
        String trimmed = value.trim();
        return trimmed.startsWith("LL1.") && trimmed.length() > 4 && JOIN_CODE.matcher(trimmed).matches();
    }

    private static String findJoinCode(String text) {
        if (text == null)
            return null;
        String decoded = text;
        try {
            decoded = URLDecoder.decode(text, "UTF-8");
        } catch (Exception ignored) {
            decoded = text;
        }
        Matcher matcher = JOIN_CODE.matcher(decoded);
        if (matcher.find())
            return matcher.group();
        return null;
    }

    private static String findLensLiteUrl(String text) {
        if (text == null)
            return null;
        Matcher matcher = URL_PATTERN.matcher(text);
        while (matcher.find()) {
            String candidate = matcher.group();
            try {
                Uri uri = Uri.parse(candidate);
                if (isAppHost(uri.getHost()))
                    return candidate;
            } catch (Exception ignored) {
                /* keep looking */
            }
        }
        return null;
    }

    /* ============================================================
       JavaScript bridge entry points
       ============================================================ */
    void bridgeIdentity(String id) {
        ioExecutor.execute(() -> {
            try {
                DeviceIdentityManager.Identity identity = DeviceIdentityManager.getIdentity(this);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("id", identity.deviceId);
                out.put("pub", identity.pubB64);
                out.put("name", getDeviceDisplayName());
                out.put("platform", "Android " + Build.VERSION.RELEASE);
                out.put("securityLevel", identity.securityLevel);
                resolve(id, out);
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeSign(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                String message = optString(args, "message", "");
                String signature = DeviceIdentityManager.sign(this, message);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("sig", signature);
                resolve(id, out);
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeSetDeviceName(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                String name = optString(args, "name", "").trim();
                if (name.isEmpty())
                    throw new IllegalArgumentException("Device name cannot be empty");
                if (name.length() > 48)
                    name = name.substring(0, 48);
                prefs().edit().putString(PREF_DEVICE_NAME, name).apply();
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("name", name);
                resolve(id, out);
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeBiometricStatus(String id) {
        runOnUiThread(() -> {
            try {
                BiometricManager manager = BiometricManager.from(this);
                int allowed = chooseAllowedAuthenticators(manager);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("available", allowed != 0);
                if (allowed == 0)
                    out.put("reason", biometricUnavailableReason(manager));
                resolve(id, out);
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeAuthenticate(String id, String argsJson) {
        runOnUiThread(() -> {
            if (pendingBiometricId != null) {
                resolve(id, errorJson("Another identity verification prompt is already open"));
                return;
            }
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                String reason = optString(args, "reason", "confirm this action").trim();
                if (reason.isEmpty())
                    reason = "confirm this action";
                BiometricManager manager = BiometricManager.from(this);
                int allowed = chooseAllowedAuthenticators(manager);
                if (allowed == 0) {
                    resolve(id, errorJson(biometricUnavailableMessage(manager)));
                    return;
                }
                BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                        .setTitle("Verify your identity")
                        .setSubtitle(reason)
                        .setAllowedAuthenticators(allowed)
                        .setConfirmationRequired(false)
                        .build();
                pendingBiometricId = id;
                BiometricPrompt prompt = new BiometricPrompt(this, getMainExecutor(),
                        new BiometricPrompt.AuthenticationCallback() {
                            @Override
                            public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                                if (pendingBiometricId == null)
                                    return;
                                pendingBiometricId = null;
                                try {
                                    String method = "platform";
                                    if (result != null) {
                                        int type = result.getAuthenticationType();
                                        if (type == BiometricPrompt.AUTHENTICATION_RESULT_TYPE_DEVICE_CREDENTIAL)
                                            method = "device_credential";
                                        else if (type == BiometricPrompt.AUTHENTICATION_RESULT_TYPE_BIOMETRIC)
                                            method = "biometric";
                                    }
                                    JSONObject out = new JSONObject();
                                    out.put("ok", true);
                                    out.put("method", method);
                                    resolve(id, out);
                                } catch (Exception e) {
                                    resolve(id, failure(e));
                                }
                            }

                            @Override
                            public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                                if (pendingBiometricId == null)
                                    return;
                                pendingBiometricId = null;
                                try {
                                    JSONObject out = new JSONObject();
                                    out.put("ok", false);
                                    out.put("error", errString == null || errString.length() == 0
                                            ? "Device authentication was cancelled" : errString.toString());
                                    out.put("code", errorCode);
                                    out.put("cancelled", errorCode == BiometricPrompt.ERROR_USER_CANCELED
                                            || errorCode == BiometricPrompt.ERROR_CANCELED
                                            || errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON);
                                    resolve(id, out);
                                } catch (Exception e) {
                                    resolve(id, failure(e));
                                }
                            }

                            @Override
                            public void onAuthenticationFailed() {
                                // The system prompt stays open for another attempt.
                            }
                        });
                prompt.authenticate(info);
            } catch (Exception e) {
                pendingBiometricId = null;
                resolve(id, failure(e));
            }
        });
    }

    private int chooseAllowedAuthenticators(BiometricManager manager) {
        int strong = BiometricManager.Authenticators.BIOMETRIC_STRONG
                | BiometricManager.Authenticators.DEVICE_CREDENTIAL;
        try {
            if (manager.canAuthenticate(strong) == BiometricManager.BIOMETRIC_SUCCESS)
                return strong;
        } catch (Exception ignored) {
            /* try weak + credential below */
        }
        int weak = BiometricManager.Authenticators.BIOMETRIC_WEAK
                | BiometricManager.Authenticators.DEVICE_CREDENTIAL;
        try {
            if (manager.canAuthenticate(weak) == BiometricManager.BIOMETRIC_SUCCESS)
                return weak;
        } catch (Exception ignored) {
            /* unavailable */
        }
        return 0;
    }

    private String biometricUnavailableReason(BiometricManager manager) {
        try {
            int strong = manager.canAuthenticate(
                    BiometricManager.Authenticators.BIOMETRIC_STRONG
                            | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
            String strongReason = statusMessage(strong);
            if (strongReason != null)
                return strongReason;
            int weak = manager.canAuthenticate(
                    BiometricManager.Authenticators.BIOMETRIC_WEAK
                            | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
            String weakReason = statusMessage(weak);
            return weakReason != null ? weakReason : "Device biometrics/passcode unavailable";
        } catch (Exception e) {
            return "Device biometrics/passcode unavailable";
        }
    }

    private String biometricUnavailableMessage(BiometricManager manager) {
        return biometricUnavailableReason(manager);
    }

    private static String statusMessage(int code) {
        switch (code) {
            case BiometricManager.BIOMETRIC_SUCCESS:
                return null;
            case BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED:
                return "No biometrics or screen lock is enrolled on this device";
            case BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE:
                return "This device has no biometric hardware";
            case BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE:
                return "Device biometrics/passcode is temporarily unavailable";
            case BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED:
                return "A security update is required before device biometrics can be used";
            case BiometricManager.BIOMETRIC_ERROR_UNSUPPORTED:
                return "Device biometrics/passcode is not supported on this device";
            case BiometricManager.BIOMETRIC_STATUS_UNKNOWN:
                return "Device biometrics/passcode status is unknown";
            default:
                return "Device biometrics/passcode unavailable";
        }
    }

    void bridgeShare(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                String title = optString(args, "title", "Vision").trim();
                String text = optString(args, "text", "");
                String url = optString(args, "url", "").trim();
                String body = text;
                if (!url.isEmpty()) {
                    if (body.isEmpty())
                        body = url;
                    else if (!body.contains(url))
                        body = body + "\n" + url;
                }
                final String shareBody = body;
                if (shareBody.trim().isEmpty()) {
                    resolve(id, errorJson("Nothing to share"));
                    return;
                }
                runOnUiThread(() -> {
                    try {
                        Intent send = new Intent(Intent.ACTION_SEND);
                        send.setType("text/plain");
                        send.putExtra(Intent.EXTRA_SUBJECT, title.isEmpty() ? "Vision" : title);
                        send.putExtra(Intent.EXTRA_TEXT, shareBody);
                        Intent chooser = Intent.createChooser(send, title.isEmpty() ? "Share via" : title);
                        startActivity(chooser);
                        JSONObject out = new JSONObject();
                        out.put("ok", true);
                        resolve(id, out);
                    } catch (Exception e) {
                        resolve(id, failure(e));
                    }
                });
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeCopyText(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                String text = optString(args, "text", "");
                runOnUiThread(() -> {
                    try {
                        ClipboardManager clipboard =
                                (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                        if (clipboard == null)
                            throw new IllegalStateException("Clipboard is unavailable");
                        clipboard.setPrimaryClip(ClipData.newPlainText("Vision", text));
                        if (Build.VERSION.SDK_INT < 33)
                            Toast.makeText(this, "Copied to clipboard", Toast.LENGTH_SHORT).show();
                        JSONObject out = new JSONObject();
                        out.put("ok", true);
                        resolve(id, out);
                    } catch (Exception e) {
                        resolve(id, failure(e));
                    }
                });
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeSaveFile(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                String name = sanitizeFileName(optString(args, "name", "download.bin"));
                String mime = optString(args, "mime", "application/octet-stream").trim();
                if (mime.isEmpty())
                    mime = "application/octet-stream";
                final String saveMime = mime;
                String encoded = optString(args, "data", "");
                byte[] data = Base64.decode(encoded, Base64.DEFAULT);
                PendingSave pending = new PendingSave(id, name, saveMime, data);
                runOnUiThread(() -> {
                    if (pendingSave != null) {
                        resolve(id, errorJson("Another file save is already in progress"));
                        return;
                    }
                    pendingSave = pending;
                    try {
                        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType(saveMime);
                        intent.putExtra(Intent.EXTRA_TITLE, name);
                        saveFileLauncher.launch(intent);
                    } catch (Exception e) {
                        pendingSave = null;
                        resolve(id, failure(e));
                    }
                });
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    private void onSaveFileResult(ActivityResult result) {
        PendingSave pending = pendingSave;
        pendingSave = null;
        if (pending == null)
            return;
        Intent data = result.getData();
        if (result.getResultCode() != RESULT_OK || data == null || data.getData() == null) {
            JSONObject out = new JSONObject();
            putQuiet(out, "ok", false);
            putQuiet(out, "cancelled", true);
            resolve(pending.id, out);
            return;
        }
        Uri uri = data.getData();
        ioExecutor.execute(() -> {
            try {
                writeBytes(uri, pending.data);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("name", pending.name);
                out.put("uri", uri.toString());
                resolve(pending.id, out);
            } catch (Exception e) {
                resolve(pending.id, failure(e));
            }
        });
    }

    private void writeBytes(Uri uri, byte[] bytes) throws Exception {
        OutputStream stream = null;
        try {
            stream = getContentResolver().openOutputStream(uri, "wt");
        } catch (Exception ignored) {
            stream = null;
        }
        if (stream == null)
            stream = getContentResolver().openOutputStream(uri, "w");
        if (stream == null)
            throw new IllegalStateException("Could not open the selected document for writing");
        try (OutputStream out = stream) {
            out.write(bytes);
            out.flush();
        }
    }

    void bridgePickFile(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                List<String> mimeTypes = new ArrayList<>();
                JSONArray arr = args.optJSONArray("mimeTypes");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        String type = arr.optString(i, "").trim();
                        if (!type.isEmpty() && type.contains("/"))
                            mimeTypes.add(type);
                    }
                }
                PendingPick pending = new PendingPick(id);
                runOnUiThread(() -> {
                    if (pendingPick != null) {
                        resolve(id, errorJson("Another file picker is already open"));
                        return;
                    }
                    pendingPick = pending;
                    try {
                        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType("*/*");
                        if (!mimeTypes.isEmpty())
                            intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toArray(new String[0]));
                        pickFileLauncher.launch(intent);
                    } catch (Exception e) {
                        pendingPick = null;
                        resolve(id, failure(e));
                    }
                });
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    private void onPickFileResult(ActivityResult result) {
        PendingPick pending = pendingPick;
        pendingPick = null;
        if (pending == null)
            return;
        Intent data = result.getData();
        if (result.getResultCode() != RESULT_OK || data == null || data.getData() == null) {
            JSONObject out = new JSONObject();
            putQuiet(out, "ok", false);
            putQuiet(out, "cancelled", true);
            resolve(pending.id, out);
            return;
        }
        Uri uri = data.getData();
        ioExecutor.execute(() -> {
            try {
                String name = displayName(uri);
                String mime = getContentResolver().getType(uri);
                if (mime == null || mime.isEmpty())
                    mime = "application/octet-stream";
                byte[] bytes = readAll(uri);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("name", name);
                out.put("mime", mime);
                out.put("size", bytes.length);
                out.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
                resolve(pending.id, out);
            } catch (Exception e) {
                resolve(pending.id, failure(e));
            }
        });
    }

    private byte[] readAll(Uri uri) throws Exception {
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null)
                throw new IllegalStateException("Could not open the selected file");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[64 * 1024];
            long total = 0;
            int n;
            while ((n = in.read(buffer)) != -1) {
                total += n;
                if (total > MAX_PICK_BYTES)
                    throw new IllegalStateException("Selected file is larger than 64 MB");
                out.write(buffer, 0, n);
            }
            return out.toByteArray();
        }
    }

    private String displayName(Uri uri) {
        String name = null;
        try (Cursor cursor = getContentResolver().query(
                uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0)
                    name = cursor.getString(index);
            }
        } catch (Exception ignored) {
            /* fall back to the URI segment */
        }
        if (name == null || name.trim().isEmpty()) {
            String last = uri.getLastPathSegment();
            name = last != null && !last.trim().isEmpty() ? last : "file";
        }
        return name;
    }

    /* ============================================================
       Persistent device storage (app vault + SAF tree roots)
       ============================================================ */
    private DeviceStorage storage() {
        if (deviceStorage == null)
            deviceStorage = new DeviceStorage(this);
        return deviceStorage;
    }

    void bridgeStorageStatus(String id) {
        ioExecutor.execute(() -> {
            try {
                resolve(id, storage().status());
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeStorageChooseRoot(String id) {
        runOnUiThread(() -> {
            if (pendingStorageRoot != null) {
                resolve(id, errorJson("Another storage folder picker is already open"));
                return;
            }
            pendingStorageRoot = new PendingStorageRoot(id);
            try {
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                        | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                        | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                        | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
                intent.putExtra("android.content.extra.SHOW_ADVANCED", true);
                storageRootLauncher.launch(intent);
            } catch (Exception e) {
                pendingStorageRoot = null;
                resolve(id, failure(e));
            }
        });
    }

    private void onStorageRootResult(ActivityResult result) {
        PendingStorageRoot pending = pendingStorageRoot;
        pendingStorageRoot = null;
        if (pending == null)
            return;
        Intent data = result.getData();
        if (result.getResultCode() != RESULT_OK || data == null || data.getData() == null) {
            JSONObject out = new JSONObject();
            putQuiet(out, "ok", false);
            putQuiet(out, "cancelled", true);
            resolve(pending.id, out);
            return;
        }
        Uri treeUri = data.getData();
        int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        ioExecutor.execute(() -> {
            try {
                resolve(pending.id, storage().chooseRoot(treeUri, flags));
            } catch (Exception e) {
                resolve(pending.id, failure(e));
            }
        });
    }

    void bridgeStorageForgetRoot(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                resolve(id, storage().forgetRoot(optString(args, "rootId", "")));
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeStorageWriteChunk(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                resolve(id, storage().writeChunk(args));
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeStorageReadChunk(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                resolve(id, storage().readChunk(args));
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeStorageStatObject(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                resolve(id, storage().statObject(args));
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeStorageDeleteObject(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                resolve(id, storage().deleteObject(args));
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeStorageListObjects(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                resolve(id, storage().listObjects(args));
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    /* ============================================================
       Bluetooth invite handoff (Classic RFCOMM, signed LL1 codes)
       ============================================================ */
    void bridgeBluetoothHost(String id, String argsJson) {
        try {
            JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
            runOnUiThread(() -> queueBluetoothOperation(id, "host", args));
        } catch (Exception e) {
            resolve(id, failure(e));
        }
    }

    void bridgeBluetoothScan(String id, String argsJson) {
        try {
            JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
            runOnUiThread(() -> queueBluetoothOperation(id, "scan", args));
        } catch (Exception e) {
            resolve(id, failure(e));
        }
    }

    void bridgeBluetoothJoin(String id, String argsJson) {
        try {
            JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
            runOnUiThread(() -> queueBluetoothOperation(id, "join", args));
        } catch (Exception e) {
            resolve(id, failure(e));
        }
    }

    void bridgeBluetoothSend(String id, String argsJson) {
        btExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                sendBluetoothCode(id, args);
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeBluetoothCancel(String id, String argsJson) {
        runOnUiThread(() -> {
            cancelBluetoothOperations();
            JSONObject out = new JSONObject();
            putQuiet(out, "ok", true);
            resolve(id, out);
        });
    }

    private void queueBluetoothOperation(String id, String purpose, JSONObject args) {
        if (pendingBt != null) {
            resolve(id, errorJson("Another Bluetooth operation is already waiting for permission or setup"));
            return;
        }
        boolean busy;
        synchronized (btStateLock) {
            if ("host".equals(purpose))
                busy = btHostActive || btHostPendingSocket != null || hasBtSessionRoleLocked("host");
            else if ("join".equals(purpose))
                busy = btJoinActive || btJoinPendingSocket != null || hasBtSessionRoleLocked("join");
            else
                busy = activeScanId != null;
        }
        if (busy) {
            resolve(id, errorJson("A Bluetooth operation is already active — cancel it or wait for it to finish"));
            return;
        }
        pendingBt = new PendingBt(id, purpose, args);
        ensureBluetoothReady(pendingBt);
    }

    private boolean hasBtSessionRoleLocked(String role) {
        for (BtSession session : btSessions.values()) {
            if (role.equals(session.role))
                return true;
        }
        return false;
    }

    private void ensureBluetoothReady(PendingBt pending) {
        if (pendingBt != pending)
            return;
        BluetoothAdapter adapter;
        try {
            adapter = BluetoothAdapter.getDefaultAdapter();
        } catch (Exception e) {
            failPendingBt(pending, "Bluetooth is unavailable on this device: " + safeMessage(e));
            return;
        }
        if (adapter == null) {
            failPendingBt(pending, "This device does not support Classic Bluetooth");
            return;
        }
        pending.adapter = adapter;
        String[] missing = missingBluetoothPermissions(pending.purpose);
        if (missing.length > 0) {
            try {
                btPermissionLauncher.launch(missing);
            } catch (Exception e) {
                failPendingBt(pending, "Could not request Bluetooth permission: " + safeMessage(e));
            }
            return;
        }
        boolean enabled;
        try {
            enabled = adapter.isEnabled();
        } catch (Exception e) {
            failPendingBt(pending, "Could not check Bluetooth state: " + safeMessage(e));
            return;
        }
        if (!enabled) {
            try {
                btEnableLauncher.launch(new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE));
            } catch (Exception e) {
                failPendingBt(pending, "Bluetooth is turned off — turn it on and try again");
            }
            return;
        }
        if ("host".equals(pending.purpose) && !pending.discoverableGranted) {
            int mode = BluetoothAdapter.SCAN_MODE_NONE;
            try {
                mode = adapter.getScanMode();
            } catch (Exception ignored) {
                /* fall through to the discoverable prompt */
            }
            if (mode != BluetoothAdapter.SCAN_MODE_CONNECTABLE_DISCOVERABLE) {
                Intent discoverable = new Intent(BluetoothAdapter.ACTION_REQUEST_DISCOVERABLE);
                discoverable.putExtra(BluetoothAdapter.EXTRA_DISCOVERABLE_DURATION, 300);
                pending.discoverableGranted = true;
                try {
                    btDiscoverableLauncher.launch(discoverable);
                } catch (Exception e) {
                    pending.discoverableGranted = false;
                    failPendingBt(pending, "Could not make this device discoverable: " + safeMessage(e));
                }
                return;
            }
            pending.discoverableGranted = true;
        }
        if ("scan".equals(pending.purpose) && Build.VERSION.SDK_INT <= 30) {
            try {
                LocationManager lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
                if (lm != null && !lm.isLocationEnabled()) {
                    failPendingBt(pending, "Turn on Location services to scan for nearby Bluetooth devices on this Android version");
                    return;
                }
            } catch (Exception ignored) {
                /* discovery will report if location is required */
            }
        }
        if (pendingBt != pending)
            return;
        pendingBt = null;
        if ("host".equals(pending.purpose))
            startBluetoothHost(pending.id, pending.args, adapter);
        else if ("scan".equals(pending.purpose))
            startBluetoothScan(pending.id, pending.args, adapter);
        else
            startBluetoothJoin(pending.id, pending.args, adapter);
    }

    private void failPendingBt(PendingBt pending, String message) {
        if (pendingBt != pending)
            return;
        pendingBt = null;
        resolve(pending.id, errorJson(message));
    }

    private void onBluetoothPermissionResult(Map<String, Boolean> result) {
        PendingBt pending = pendingBt;
        if (pending == null)
            return;
        if (missingBluetoothPermissions(pending.purpose).length > 0) {
            failPendingBt(pending, "Bluetooth permission denied — allow Nearby devices for Vision and try again");
            return;
        }
        ensureBluetoothReady(pending);
    }

    private void onBluetoothEnableResult(ActivityResult result) {
        PendingBt pending = pendingBt;
        if (pending == null)
            return;
        BluetoothAdapter adapter = pending.adapter == null ? BluetoothAdapter.getDefaultAdapter() : pending.adapter;
        boolean enabled = false;
        try {
            enabled = adapter != null && adapter.isEnabled();
        } catch (Exception ignored) {
            /* treated as disabled */
        }
        if (result.getResultCode() != RESULT_OK || !enabled) {
            failPendingBt(pending, "Bluetooth is turned off — turn it on and try again");
            return;
        }
        ensureBluetoothReady(pending);
    }

    private void onBluetoothDiscoverableResult(ActivityResult result) {
        PendingBt pending = pendingBt;
        if (pending == null)
            return;
        if (result.getResultCode() == RESULT_CANCELED) {
            pending.discoverableGranted = false;
            failPendingBt(pending, "Make this device discoverable so the other phone can find it over Bluetooth");
            return;
        }
        pending.discoverableGranted = true;
        ensureBluetoothReady(pending);
    }

    private String[] missingBluetoothPermissions(String purpose) {
        List<String> missing = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 31) {
            String[] required = new String[]{
                    Manifest.permission.BLUETOOTH_SCAN,
                    Manifest.permission.BLUETOOTH_CONNECT,
                    Manifest.permission.BLUETOOTH_ADVERTISE,
            };
            for (String permission : required) {
                if (ContextCompat.checkSelfPermission(this, permission) != PackageManager.PERMISSION_GRANTED)
                    missing.add(permission);
            }
        } else if ("scan".equals(purpose)
                && ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            // Classic discovery on Android 11 and older is gated by location
            // permission; hosting and joining use the install-time Bluetooth
            // permissions instead.
            missing.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        return missing.toArray(new String[0]);
    }

    private void startBluetoothHost(String id, JSONObject args, BluetoothAdapter adapter) {
        final String code = optString(args, "code", "").trim();
        if (code.isEmpty() || code.length() > BT_MAX_CODE_CHARS) {
            resolve(id, errorJson("The invite code is missing or too large for Bluetooth handoff"));
            return;
        }
        String rawLabel = optString(args, "label", "Vision Invite").trim();
        final String label = rawLabel.isEmpty() ? "Vision Invite"
                : (rawLabel.length() > 80 ? rawLabel.substring(0, 80) : rawLabel);
        synchronized (btStateLock) {
            btHostActive = true;
        }
        btExecutor.execute(() -> {
            BluetoothServerSocket server = null;
            BluetoothSocket socket = null;
            ScheduledFuture<?> acceptTimeout = null;
            BtSession created = null;
            try {
                synchronized (btStateLock) {
                    if (!btHostActive)
                        throw new IOException("Bluetooth invite handoff cancelled");
                    server = adapter.listenUsingRfcommWithServiceRecord(label, BT_INVITE_UUID);
                    btHostServer = server;
                }
                final BluetoothServerSocket pendingServer = server;
                acceptTimeout = btScheduler.schedule(
                        () -> closeQuietly(pendingServer), BT_ACCEPT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                socket = server.accept();
                acceptTimeout.cancel(false);
                final BluetoothSocket peerSocket = socket;
                synchronized (btStateLock) {
                    if (!btHostActive)
                        throw new IOException("Bluetooth invite handoff cancelled");
                    btHostServer = null;
                    btHostPendingSocket = peerSocket;
                }
                closeQuietly(server);
                server = null;
                BufferedReader reader = new BufferedReader(
                        new InputStreamReader(peerSocket.getInputStream(), StandardCharsets.UTF_8));
                BufferedWriter writer = new BufferedWriter(
                        new OutputStreamWriter(peerSocket.getOutputStream(), StandardCharsets.UTF_8));
                writeLine(writer, code);
                ScheduledFuture<?> readTimeout = btScheduler.schedule(
                        () -> closeQuietly(peerSocket), BT_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                String joinCode;
                try {
                    joinCode = readLineLimited(reader);
                } finally {
                    readTimeout.cancel(false);
                }
                if (joinCode == null || joinCode.isEmpty())
                    throw new IOException("The joining device disconnected before returning a join code");
                if (!joinCode.startsWith("LL1."))
                    throw new IOException("The joining device returned an invalid join code");
                String sessionId = nextBtSessionId("h");
                BtSession session = new BtSession(sessionId, "host", peerSocket, reader, writer);
                created = session;
                synchronized (btStateLock) {
                    if (!btHostActive)
                        throw new IOException("Bluetooth invite handoff cancelled");
                    btSessions.put(sessionId, session);
                    btHostPendingSocket = null;
                    btHostActive = false;
                }
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("sessionId", sessionId);
                out.put("code", joinCode);
                out.put("peerName", safeDeviceName(peerSocket.getRemoteDevice()));
                resolve(id, out);
            } catch (Exception e) {
                if (created != null) {
                    btSessions.remove(created.id, created);
                    created.close();
                }
                if (socket != null)
                    closeQuietly(socket);
                synchronized (btStateLock) {
                    btHostServer = null;
                    btHostPendingSocket = null;
                    btHostActive = false;
                }
                resolve(id, failure(e));
            } finally {
                if (acceptTimeout != null)
                    acceptTimeout.cancel(false);
                closeQuietly(server);
                synchronized (btStateLock) {
                    if (btHostServer == server)
                        btHostServer = null;
                    if (btHostPendingSocket == socket)
                        btHostPendingSocket = null;
                    btHostActive = false;
                }
            }
        });
    }

    private void startBluetoothJoin(String id, JSONObject args, BluetoothAdapter adapter) {
        final String address = optString(args, "address", "").trim();
        if (!BluetoothAdapter.checkBluetoothAddress(address)) {
            resolve(id, errorJson("Choose a valid nearby Bluetooth device"));
            return;
        }
        synchronized (btStateLock) {
            btJoinActive = true;
        }
        btExecutor.execute(() -> {
            BluetoothSocket socket = null;
            ScheduledFuture<?> timeout = null;
            BtSession created = null;
            try {
                try {
                    adapter.cancelDiscovery();
                } catch (Exception ignored) {
                    /* discovery may not be running */
                }
                BluetoothDevice device = adapter.getRemoteDevice(address);
                synchronized (btStateLock) {
                    if (!btJoinActive)
                        throw new IOException("Bluetooth join cancelled");
                    socket = device.createRfcommSocketToServiceRecord(BT_INVITE_UUID);
                    btJoinPendingSocket = socket;
                }
                final BluetoothSocket peerSocket = socket;
                timeout = btScheduler.schedule(
                        () -> closeQuietly(peerSocket), BT_CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                peerSocket.connect();
                timeout.cancel(false);
                BufferedReader reader = new BufferedReader(
                        new InputStreamReader(peerSocket.getInputStream(), StandardCharsets.UTF_8));
                BufferedWriter writer = new BufferedWriter(
                        new OutputStreamWriter(peerSocket.getOutputStream(), StandardCharsets.UTF_8));
                timeout = btScheduler.schedule(
                        () -> closeQuietly(peerSocket), BT_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                String inviteCode;
                try {
                    inviteCode = readLineLimited(reader);
                } finally {
                    timeout.cancel(false);
                }
                if (inviteCode == null || inviteCode.isEmpty())
                    throw new IOException("The nearby device sent no invite over Bluetooth");
                if (!inviteCode.startsWith("LL1."))
                    throw new IOException("That Bluetooth device is not offering a Vision invite");
                String sessionId = nextBtSessionId("j");
                BtSession session = new BtSession(sessionId, "join", peerSocket, reader, writer);
                created = session;
                synchronized (btStateLock) {
                    if (!btJoinActive)
                        throw new IOException("Bluetooth join cancelled");
                    btSessions.put(sessionId, session);
                    btJoinPendingSocket = null;
                    btJoinActive = false;
                }
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("sessionId", sessionId);
                out.put("code", inviteCode);
                out.put("peerName", safeDeviceName(device));
                resolve(id, out);
            } catch (Exception e) {
                if (created != null) {
                    btSessions.remove(created.id, created);
                    created.close();
                }
                if (socket != null)
                    closeQuietly(socket);
                synchronized (btStateLock) {
                    btJoinPendingSocket = null;
                    btJoinActive = false;
                }
                resolve(id, failure(e));
            } finally {
                if (timeout != null)
                    timeout.cancel(false);
                synchronized (btStateLock) {
                    if (btJoinPendingSocket == socket)
                        btJoinPendingSocket = null;
                    btJoinActive = false;
                }
            }
        });
    }

    private void sendBluetoothCode(String id, JSONObject args) {
        String sessionId = optString(args, "sessionId", "");
        String code = optString(args, "code", "");
        BtSession session = btSessions.get(sessionId);
        if (session == null) {
            resolve(id, errorJson("Bluetooth handoff session is no longer active"));
            return;
        }
        if (code.isEmpty()) {
            btSessions.remove(sessionId, session);
            session.close();
            JSONObject out = new JSONObject();
            putQuiet(out, "ok", true);
            resolve(id, out);
            return;
        }
        if (code.length() > BT_MAX_CODE_CHARS) {
            resolve(id, errorJson("Bluetooth handoff payload is too large"));
            return;
        }
        try {
            JSONObject out = new JSONObject();
            synchronized (session) {
                if (session.closed)
                    throw new IOException("Bluetooth handoff session is closed");
                writeLine(session.writer, code);
                if ("host".equals(session.role)) {
                    btSessions.remove(sessionId, session);
                    session.close();
                    out.put("ok", true);
                } else {
                    ScheduledFuture<?> timeout = btScheduler.schedule(
                            () -> closeQuietly(session.socket), BT_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                    String accept;
                    try {
                        accept = readLineLimited(session.reader);
                    } finally {
                        timeout.cancel(false);
                    }
                    btSessions.remove(sessionId, session);
                    session.close();
                    if (accept == null || accept.isEmpty())
                        throw new IOException("The inviter closed Bluetooth handoff without returning an accept code");
                    out.put("ok", true);
                    out.put("code", accept);
                }
            }
            resolve(id, out);
        } catch (Exception e) {
            btSessions.remove(sessionId, session);
            session.close();
            resolve(id, failure(e));
        }
    }

    private void startBluetoothScan(String id, JSONObject args, BluetoothAdapter adapter) {
        if (activeScanId != null) {
            resolve(id, errorJson("A Bluetooth scan is already running"));
            return;
        }
        long duration = Math.max(3000L, Math.min(20000L, args.optLong("durationMs", 8000L)));
        final Map<String, JSONObject> found = new LinkedHashMap<>();
        try {
            for (BluetoothDevice device : adapter.getBondedDevices())
                addBtDevice(found, device, Short.MIN_VALUE);
        } catch (Exception ignored) {
            /* bonded device listing is optional */
        }
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || intent.getAction() == null)
                    return;
                if (BluetoothDevice.ACTION_FOUND.equals(intent.getAction())) {
                    BluetoothDevice device;
                    if (Build.VERSION.SDK_INT >= 33)
                        device = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice.class);
                    else
                        device = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                    if (device != null)
                        addBtDevice(found, device,
                                intent.getShortExtra(BluetoothDevice.EXTRA_RSSI, Short.MIN_VALUE));
                } else if (BluetoothAdapter.ACTION_DISCOVERY_FINISHED.equals(intent.getAction())) {
                    finishBluetoothScan(false, null);
                }
            }
        };
        IntentFilter filter = new IntentFilter(BluetoothDevice.ACTION_FOUND);
        filter.addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED);
        try {
            ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
        } catch (Exception e) {
            resolve(id, failure(e));
            return;
        }
        activeScanId = id;
        btScanReceiver = receiver;
        btScanAdapter = adapter;
        btScanDevices = found;
        Runnable timeout = () -> finishBluetoothScan(false, null);
        btScanTimeout = timeout;
        mainHandler.postDelayed(timeout, duration);
        try {
            if (!adapter.startDiscovery())
                finishBluetoothScan(true, "Could not start Bluetooth discovery — Bluetooth may be busy");
        } catch (Exception e) {
            finishBluetoothScan(true, "Could not start Bluetooth discovery: " + safeMessage(e));
        }
    }

    private void finishBluetoothScan(boolean cancelled, String error) {
        String id = activeScanId;
        if (id == null)
            return;
        activeScanId = null;
        if (btScanTimeout != null) {
            mainHandler.removeCallbacks(btScanTimeout);
            btScanTimeout = null;
        }
        BluetoothAdapter adapter = btScanAdapter;
        btScanAdapter = null;
        if (adapter != null) {
            try {
                adapter.cancelDiscovery();
            } catch (Exception ignored) {
                /* discovery already finished */
            }
        }
        BroadcastReceiver receiver = btScanReceiver;
        btScanReceiver = null;
        if (receiver != null) {
            try {
                unregisterReceiver(receiver);
            } catch (Exception ignored) {
                /* already unregistered */
            }
        }
        Map<String, JSONObject> found = btScanDevices;
        btScanDevices = null;
        JSONObject out;
        if (cancelled || error != null) {
            out = errorJson(error != null ? error : "Bluetooth scan cancelled");
            if (cancelled)
                putQuiet(out, "cancelled", true);
        } else {
            out = new JSONObject();
            putQuiet(out, "ok", true);
            JSONArray devices = new JSONArray();
            if (found != null) {
                for (JSONObject device : found.values())
                    devices.put(device);
            }
            putQuiet(out, "devices", devices);
        }
        resolve(id, out);
    }

    private static void addBtDevice(Map<String, JSONObject> found, BluetoothDevice device, short rssi) {
        if (device == null || found == null)
            return;
        String address;
        try {
            address = device.getAddress();
        } catch (Exception e) {
            return;
        }
        if (address == null || address.isEmpty() || found.containsKey(address))
            return;
        String name = "";
        try {
            name = device.getName();
        } catch (Exception ignored) {
            /* name may require permission or be unavailable before discovery */
        }
        if (name == null)
            name = "";
        name = name.trim();
        JSONObject out = new JSONObject();
        putQuiet(out, "address", address);
        putQuiet(out, "name", name.isEmpty() ? address : name);
        try {
            putQuiet(out, "bonded", device.getBondState() == BluetoothDevice.BOND_BONDED);
        } catch (Exception ignored) {
            putQuiet(out, "bonded", false);
        }
        if (rssi != Short.MIN_VALUE)
            putQuiet(out, "rssi", (int) rssi);
        found.put(address, out);
    }

    private static String safeDeviceName(BluetoothDevice device) {
        if (device != null) {
            try {
                String name = device.getName();
                if (name != null && !name.trim().isEmpty())
                    return name.trim();
                String address = device.getAddress();
                if (address != null && !address.isEmpty())
                    return address;
            } catch (Exception ignored) {
                /* fall through */
            }
        }
        return "nearby device";
    }

    private synchronized String nextBtSessionId(String role) {
        btSessionSeq += 1;
        return "bt" + role + "_" + btSessionSeq + "_" + System.nanoTime();
    }

    private static void writeLine(BufferedWriter writer, String line) throws IOException {
        writer.write(line);
        writer.write('\n');
        writer.flush();
    }

    private static String readLineLimited(BufferedReader reader) throws IOException {
        StringBuilder out = new StringBuilder();
        int c;
        boolean sawAny = false;
        while ((c = reader.read()) != -1) {
            if (c == '\n')
                return out.toString().trim();
            if (c == '\r')
                continue;
            if (out.length() >= BT_MAX_CODE_CHARS)
                throw new IOException("Bluetooth handoff payload is too large");
            out.append((char) c);
            sawAny = true;
        }
        return sawAny ? out.toString().trim() : null;
    }

    private void cancelBluetoothOperations() {
        PendingBt pending = pendingBt;
        if (pending != null) {
            pendingBt = null;
            JSONObject out = errorJson("Bluetooth setup cancelled");
            putQuiet(out, "cancelled", true);
            resolve(pending.id, out);
        }
        if (activeScanId != null)
            finishBluetoothScan(true, null);
        synchronized (btStateLock) {
            btHostActive = false;
            btJoinActive = false;
            closeQuietly(btHostServer);
            btHostServer = null;
            closeQuietly(btHostPendingSocket);
            btHostPendingSocket = null;
            closeQuietly(btJoinPendingSocket);
            btJoinPendingSocket = null;
            List<BtSession> sessions = new ArrayList<>(btSessions.values());
            btSessions.clear();
            for (BtSession session : sessions)
                session.close();
        }
    }

    private static void closeQuietly(Closeable closeable) {
        if (closeable == null)
            return;
        try {
            closeable.close();
        } catch (Exception ignored) {
            /* best effort */
        }
    }

    /* ============================================================
       Android auto-updater
       ============================================================ */
    void bridgeUpdaterConfig(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                JSONObject out = AppUpdater.handleConfig(this, args);
                resolve(id, out);
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeCheckForUpdate(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                String manifestUrl = optString(args, "manifestUrl", "").trim();
                JSONObject out = AppUpdater.checkForUpdate(this, manifestUrl);
                resolve(id, out);
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    void bridgeDownloadAndInstall(String id, String argsJson) {
        ioExecutor.execute(() -> {
            try {
                JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                JSONObject update = args.optJSONObject("update");
                JSONObject downloaded = AppUpdater.downloadApk(this, update);
                File apk = new File(downloaded.getString("file"));
                runOnUiThread(() -> beginInstallApk(id, apk, downloaded));
            } catch (Exception e) {
                resolve(id, failure(e));
            }
        });
    }

    private void beginInstallApk(String id, File apk, JSONObject out) {
        if (apk == null || !apk.exists()) {
            resolve(id, errorJson("Downloaded APK is missing"));
            return;
        }
        if (AppUpdater.canInstallPackages(this)) {
            launchApkInstaller(id, apk, out);
            return;
        }
        if (pendingInstall != null) {
            resolve(id, errorJson("Another update install prompt is already open"));
            return;
        }
        pendingInstall = new PendingInstall(id, apk, out);
        try {
            Intent intent = new Intent(
                    android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getPackageName()));
            installPermissionLauncher.launch(intent);
        } catch (Exception e) {
            pendingInstall = null;
            putQuiet(out, "ok", false);
            putQuiet(out, "needsPermission", true);
            putQuiet(out, "error", "Allow Vision to install unknown apps in system settings, then tap Install again");
            resolve(id, out);
        }
    }

    private void onInstallPermissionResult(ActivityResult result) {
        PendingInstall pending = pendingInstall;
        pendingInstall = null;
        if (pending == null)
            return;
        if (AppUpdater.canInstallPackages(this) && pending.apk.exists()) {
            launchApkInstaller(pending.id, pending.apk, pending.out);
            return;
        }
        putQuiet(pending.out, "ok", false);
        putQuiet(pending.out, "needsPermission", true);
        putQuiet(pending.out, "error", "Allow Vision to install unknown apps in system settings, then tap Install again");
        resolve(pending.id, pending.out);
    }

    private void launchApkInstaller(String id, File apk, JSONObject out) {
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".updates", apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            putQuiet(out, "ok", true);
            putQuiet(out, "started", true);
            resolve(id, out);
        } catch (Exception e) {
            putQuiet(out, "ok", false);
            putQuiet(out, "error", safeMessage(e));
            resolve(id, out);
        }
    }

    /* ============================================================
       WebView <input type=file> chooser
       ============================================================ */
    private boolean launchWebFileChooser(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (pendingFileChooser != null) {
            pendingFileChooser.onReceiveValue(null);
            pendingFileChooser = null;
        }
        pendingFileChooser = callback;
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            List<String> mimeTypes = new ArrayList<>();
            if (params != null && params.getAcceptTypes() != null) {
                for (String raw : params.getAcceptTypes()) {
                    if (raw == null)
                        continue;
                    String type = raw.trim();
                    if (type.contains("/") && !type.startsWith("."))
                        mimeTypes.add(type);
                }
            }
            if (!mimeTypes.isEmpty())
                intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toArray(new String[0]));
            if (params != null && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE)
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            webFileChooserLauncher.launch(intent);
            return true;
        } catch (Exception e) {
            pendingFileChooser = null;
            callback.onReceiveValue(null);
            return false;
        }
    }

    private void onWebFileChooserResult(ActivityResult result) {
        ValueCallback<Uri[]> callback = pendingFileChooser;
        pendingFileChooser = null;
        if (callback == null)
            return;
        Intent data = result.getData();
        if (result.getResultCode() != RESULT_OK || data == null) {
            callback.onReceiveValue(null);
            return;
        }
        List<Uri> uris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null)
                    uris.add(uri);
            }
        }
        if (uris.isEmpty() && data.getData() != null)
            uris.add(data.getData());
        if (uris.isEmpty())
            callback.onReceiveValue(null);
        else
            callback.onReceiveValue(uris.toArray(new Uri[0]));
    }

    /* ============================================================
       Bridge transport helpers
       ============================================================ */
    private void resolve(String id, JSONObject payload) {
        String payloadJson = payload == null ? "{\"ok\":false,\"error\":\"empty native response\"}" : payload.toString();
        String script = "(function(){try{if(window.__lensliteNativeResolve)"
                + "window.__lensliteNativeResolve(" + JSONObject.quote(String.valueOf(id))
                + "," + JSONObject.quote(payloadJson) + ");}catch(e){}})();";
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed() || webView == null)
                return;
            webView.evaluateJavascript(script, null);
        });
    }

    private static JSONObject errorJson(String message) {
        JSONObject out = new JSONObject();
        putQuiet(out, "ok", false);
        putQuiet(out, "error", message == null || message.isEmpty() ? "Native operation failed" : message);
        return out;
    }

    private static JSONObject failure(Exception e) {
        return errorJson(safeMessage(e));
    }

    private static String safeMessage(Exception e) {
        if (e == null)
            return "Native operation failed";
        String msg = e.getMessage();
        return msg == null || msg.trim().isEmpty() ? e.getClass().getSimpleName() : msg;
    }

    private static void putQuiet(JSONObject obj, String key, Object value) {
        try {
            obj.put(key, value);
        } catch (Exception ignored) {
            /* JSONObject.put only fails on NaN/infinite or invalid keys */
        }
    }

    private static String optString(JSONObject obj, String key, String fallback) {
        if (obj == null || !obj.has(key) || obj.isNull(key))
            return fallback;
        String value = obj.optString(key, fallback);
        return value == null ? fallback : value;
    }

    private static String sanitizeFileName(String raw) {
        String name = raw == null ? "" : raw.trim();
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0)
            name = name.substring(slash + 1);
        if (name.isEmpty())
            name = "download.bin";
        if (name.length() > 120)
            name = name.substring(0, 120);
        return name;
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private String getDeviceDisplayName() {
        String stored = prefs().getString(PREF_DEVICE_NAME, "");
        if (stored != null && !stored.trim().isEmpty())
            return stored.trim();
        String manufacturer = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        String combined = (manufacturer + " " + model).trim();
        if (combined.isEmpty() || combined.equalsIgnoreCase("unknown"))
            combined = "Android device";
        return combined.length() > 48 ? combined.substring(0, 48) : combined;
    }

    private void toast(String message) {
        runOnUiThread(() -> Toast.makeText(this, message, Toast.LENGTH_SHORT).show());
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null)
            webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null)
            webView.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        cancelBluetoothOperations();
        if (webView != null) {
            webView.removeJavascriptInterface(BRIDGE_NAME);
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            webView.destroy();
            webView = null;
        }
        ioExecutor.shutdownNow();
        btExecutor.shutdownNow();
        btScheduler.shutdownNow();
        super.onDestroy();
    }
}
