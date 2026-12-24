package dev.lenslite.app;

import android.webkit.JavascriptInterface;

/**
 * JavaScript bridge exposed as window.LensLiteAndroidRaw. The browser helper
 * (console/src/lib/native.js) calls these methods with (requestId, argsJson)
 * and receives async results through window.__lensliteNativeResolve.
 */
final class NativeBridge {
    private final MainActivity activity;

    NativeBridge(MainActivity activity) {
        this.activity = activity;
    }

    @JavascriptInterface
    public void identity(String id, String argsJson) {
        activity.bridgeIdentity(id);
    }

    @JavascriptInterface
    public void sign(String id, String argsJson) {
        activity.bridgeSign(id, argsJson);
    }

    @JavascriptInterface
    public void setDeviceName(String id, String argsJson) {
        activity.bridgeSetDeviceName(id, argsJson);
    }

    @JavascriptInterface
    public void biometricStatus(String id, String argsJson) {
        activity.bridgeBiometricStatus(id);
    }

    @JavascriptInterface
    public void authenticate(String id, String argsJson) {
        activity.bridgeAuthenticate(id, argsJson);
    }

    @JavascriptInterface
    public void share(String id, String argsJson) {
        activity.bridgeShare(id, argsJson);
    }

    @JavascriptInterface
    public void copyText(String id, String argsJson) {
        activity.bridgeCopyText(id, argsJson);
    }

    @JavascriptInterface
    public void saveFile(String id, String argsJson) {
        activity.bridgeSaveFile(id, argsJson);
    }

    @JavascriptInterface
    public void pickFile(String id, String argsJson) {
        activity.bridgePickFile(id, argsJson);
    }

    @JavascriptInterface
    public void storageStatus(String id, String argsJson) {
        activity.bridgeStorageStatus(id);
    }

    @JavascriptInterface
    public void storageChooseRoot(String id, String argsJson) {
        activity.bridgeStorageChooseRoot(id);
    }

    @JavascriptInterface
    public void storageForgetRoot(String id, String argsJson) {
        activity.bridgeStorageForgetRoot(id, argsJson);
    }

    @JavascriptInterface
    public void storageWriteChunk(String id, String argsJson) {
        activity.bridgeStorageWriteChunk(id, argsJson);
    }

    @JavascriptInterface
    public void storageReadChunk(String id, String argsJson) {
        activity.bridgeStorageReadChunk(id, argsJson);
    }

    @JavascriptInterface
    public void storageStatObject(String id, String argsJson) {
        activity.bridgeStorageStatObject(id, argsJson);
    }

    @JavascriptInterface
    public void storageDeleteObject(String id, String argsJson) {
        activity.bridgeStorageDeleteObject(id, argsJson);
    }

    @JavascriptInterface
    public void storageListObjects(String id, String argsJson) {
        activity.bridgeStorageListObjects(id, argsJson);
    }

    @JavascriptInterface
    public void updaterConfig(String id, String argsJson) {
        activity.bridgeUpdaterConfig(id, argsJson);
    }

    @JavascriptInterface
    public void checkForUpdate(String id, String argsJson) {
        activity.bridgeCheckForUpdate(id, argsJson);
    }

    @JavascriptInterface
    public void downloadAndInstall(String id, String argsJson) {
        activity.bridgeDownloadAndInstall(id, argsJson);
    }

    @JavascriptInterface
    public void bluetoothHost(String id, String argsJson) {
        activity.bridgeBluetoothHost(id, argsJson);
    }

    @JavascriptInterface
    public void bluetoothScan(String id, String argsJson) {
        activity.bridgeBluetoothScan(id, argsJson);
    }

    @JavascriptInterface
    public void bluetoothJoin(String id, String argsJson) {
        activity.bridgeBluetoothJoin(id, argsJson);
    }

    @JavascriptInterface
    public void bluetoothSend(String id, String argsJson) {
        activity.bridgeBluetoothSend(id, argsJson);
    }

    @JavascriptInterface
    public void bluetoothCancel(String id, String argsJson) {
        activity.bridgeBluetoothCancel(id, argsJson);
    }
}
