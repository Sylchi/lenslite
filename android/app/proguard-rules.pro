# LensLite Android shell loads the signed web bundle into a hardened WebView.
# The browser code is JavaScript, so no reflection-based shrinking is needed.
-keepattributes JavascriptInterface
-keepclassmembers class dev.lenslite.app.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
