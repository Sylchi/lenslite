package dev.lenslite.app;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.os.StatFs;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.system.ErrnoException;
import android.system.Os;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileDescriptor;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * Persistent device storage exposed to the console WebView.
 *
 * Two roots are supported:
 *  - "app": a private vision-vault directory inside the app's external files
 *    directory (falling back to internal filesDir). No permission prompt.
 *  - "saf-*": a user-granted Storage Access Framework tree. The persisted
 *    tree URI is kept in SharedPreferences and only the app-owned
 *    "vision-vault" subfolder is visible to JavaScript.
 *
 * Writes and reads are chunked by the bridge so a single WebView call never
 * needs to carry an entire file. Keys are validated relative paths below the
 * root; raw content:// URIs never cross into JavaScript.
 */
final class DeviceStorage {
    private static final String VAULT_DIR = "vision-vault";
    private static final String PREF_STORAGE_ROOTS = "storage_roots_v1";
    private static final Pattern KEY_PART = Pattern.compile("[A-Za-z0-9._-]+");
    private static final int MAX_KEY_SEGMENTS = 12;
    private static final int MAX_KEY_PART_CHARS = 120;
    private static final int MAX_LIST_OBJECTS = 10000;
    private static final int MAX_SAF_DEPTH = 16;
    private static final int MAX_STORAGE_CHUNK_BYTES = 4 * 1024 * 1024;

    private final Context context;
    private final ContentResolver resolver;
    private final SharedPreferences prefs;

    private static final class Root {
        String id;
        String kind;
        String uri;
        String label;
        String docId;
        long addedAt;

        JSONObject toJson() {
            JSONObject out = new JSONObject();
            putQuiet(out, "id", id);
            putQuiet(out, "kind", kind);
            putQuiet(out, "uri", uri);
            putQuiet(out, "label", label);
            putQuiet(out, "docId", docId);
            putQuiet(out, "addedAt", addedAt);
            return out;
        }

        static Root fromJson(JSONObject obj) {
            Root root = new Root();
            root.id = obj.optString("id", "");
            root.kind = obj.optString("kind", "android-saf");
            root.uri = obj.optString("uri", "");
            root.label = obj.optString("label", "Android folder");
            root.docId = obj.optString("docId", "");
            root.addedAt = obj.optLong("addedAt", 0L);
            return root;
        }
    }

    DeviceStorage(Context context) {
        this.context = context.getApplicationContext();
        this.resolver = this.context.getContentResolver();
        this.prefs = this.context.getSharedPreferences("lenslite_native", Context.MODE_PRIVATE);
    }

    synchronized JSONObject status() throws Exception {
        List<Root> roots = allRoots();
        JSONArray arr = new JSONArray();
        for (Root root : roots) {
            arr.put(rootInfo(root));
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", "android");
        out.put("vaultDirName", VAULT_DIR);
        out.put("roots", arr);
        out.put("generatedAt", System.currentTimeMillis());
        return out;
    }

    synchronized JSONObject chooseRoot(Uri treeUri, int takeFlags) throws Exception {
        if (treeUri == null)
            throw new IllegalArgumentException("No folder was selected");
        int flags = takeFlags & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        if (flags == 0)
            flags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
        resolver.takePersistableUriPermission(treeUri, flags);
        String uriText = treeUri.toString();
        List<Root> roots = readStoredRoots();
        Root root = null;
        for (Root item : roots) {
            if (uriText.equals(item.uri)) {
                root = item;
                break;
            }
        }
        boolean isNew = root == null;
        if (isNew)
            root = new Root();
        root.kind = "android-saf";
        root.uri = uriText;
        root.id = isNew ? "saf-" + UUID.nameUUIDFromBytes(uriText.getBytes(StandardCharsets.UTF_8))
                .toString().replace("-", "").substring(0, 12) : root.id;
        root.label = safTreeLabel(treeUri);
        root.addedAt = isNew ? System.currentTimeMillis() : root.addedAt;
        root.docId = ensureSafVault(root);
        if (isNew)
            roots.add(root);
        writeStoredRoots(roots);
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("rootId", root.id);
        out.put("root", rootInfo(root));
        return out;
    }

    synchronized JSONObject forgetRoot(String rootId) throws Exception {
        String id = String.valueOf(rootId == null ? "" : rootId).trim();
        if (id.isEmpty() || "app".equals(id))
            throw new IllegalArgumentException("The Vision app vault cannot be removed");
        List<Root> roots = readStoredRoots();
        Root found = null;
        for (int i = 0; i < roots.size(); i++) {
            if (id.equals(roots.get(i).id)) {
                found = roots.remove(i);
                break;
            }
        }
        if (found != null) {
            writeStoredRoots(roots);
            try {
                resolver.releasePersistableUriPermission(
                        Uri.parse(found.uri),
                        Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } catch (Exception ignored) {
                /* permission may already be gone */
            }
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("rootId", id);
        out.put("removed", found != null);
        return out;
    }

    synchronized JSONObject writeChunk(JSONObject args) throws Exception {
        Root root = requireRoot(optString(args, "rootId", "app"));
        String[] segments = safeSegments(optString(args, "key", ""));
        long offset = args.optLong("offset", -1L);
        if (offset < 0)
            throw new IllegalArgumentException("storage offset must be non-negative");
        String encoded = optString(args, "data", "");
        byte[] data;
        try {
            data = android.util.Base64.decode(encoded, android.util.Base64.DEFAULT);
        } catch (Exception e) {
            throw new IllegalArgumentException("invalid base64 storage chunk");
        }
        if (data.length > MAX_STORAGE_CHUNK_BYTES)
            throw new IllegalArgumentException("storage chunk exceeds " + MAX_STORAGE_CHUNK_BYTES + " bytes");
        long size;
        if ("android-app".equals(root.kind)) {
            File file = appVaultFile(segments, true);
            size = writeFileChunk(file, offset, data);
        } else {
            size = writeSafChunk(root, segments, offset, data);
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("key", joinSegments(segments));
        out.put("offset", offset);
        out.put("written", data.length);
        out.put("size", size);
        return out;
    }

    synchronized JSONObject readChunk(JSONObject args) throws Exception {
        Root root = requireRoot(optString(args, "rootId", "app"));
        String[] segments = safeSegments(optString(args, "key", ""));
        long offset = args.optLong("offset", -1L);
        if (offset < 0)
            throw new IllegalArgumentException("storage offset must be non-negative");
        int length = args.optInt("length", 256 * 1024);
        if (length <= 0)
            length = 256 * 1024;
        if (length > MAX_STORAGE_CHUNK_BYTES)
            length = MAX_STORAGE_CHUNK_BYTES;
        byte[] buffer = new byte[length];
        int read;
        long size;
        if ("android-app".equals(root.kind)) {
            File file = appVaultFile(segments, false);
            if (!file.exists() || !file.isFile())
                throw new IllegalStateException("Storage object not found: " + joinSegments(segments));
            size = file.length();
            read = readFileChunk(file, offset, buffer);
        } else {
            long[] sizeOut = new long[1];
            read = readSafChunk(root, segments, offset, buffer, sizeOut);
            size = sizeOut[0];
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("key", joinSegments(segments));
        out.put("offset", offset);
        out.put("size", size);
        out.put("read", read);
        out.put("eof", size >= 0 ? offset + read >= size : read < length);
        out.put("data", android.util.Base64.encodeToString(buffer, 0, read, android.util.Base64.NO_WRAP));
        return out;
    }

    synchronized JSONObject statObject(JSONObject args) throws Exception {
        Root root = requireRoot(optString(args, "rootId", "app"));
        String[] segments = safeSegments(optString(args, "key", ""));
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("key", joinSegments(segments));
        if ("android-app".equals(root.kind)) {
            File file = appVaultFile(segments, false);
            boolean exists = file.exists() && file.isFile();
            out.put("exists", exists);
            out.put("size", exists ? file.length() : 0L);
            out.put("updatedAt", exists ? file.lastModified() : 0L);
        } else {
            SafEntry entry = findSafFile(root, segments);
            out.put("exists", entry != null);
            out.put("size", entry != null ? entry.size : 0L);
            out.put("updatedAt", entry != null ? entry.updatedAt : 0L);
        }
        return out;
    }

    synchronized JSONObject deleteObject(JSONObject args) throws Exception {
        Root root = requireRoot(optString(args, "rootId", "app"));
        String[] segments = safeSegments(optString(args, "key", ""));
        boolean existed = false;
        if ("android-app".equals(root.kind)) {
            File file = appVaultFile(segments, false);
            if (file.exists() && file.isFile())
                existed = file.delete();
        } else {
            SafEntry entry = findSafFile(root, segments);
            if (entry != null) {
                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(root.uri), entry.docId);
                try {
                    existed = DocumentsContract.deleteDocument(resolver, docUri);
                } catch (Exception ignored) {
                    existed = false;
                }
            }
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("key", joinSegments(segments));
        out.put("existed", existed);
        return out;
    }

    synchronized JSONObject listObjects(JSONObject args) throws Exception {
        Root root = requireRoot(optString(args, "rootId", "app"));
        String prefix = optString(args, "prefix", "");
        JSONArray objects = new JSONArray();
        if ("android-app".equals(root.kind)) {
            File vault = appVaultDir();
            listAppFiles(vault, "", objects, prefix);
        } else {
            Uri treeUri = Uri.parse(root.uri);
            String vaultDocId = safVaultDocId(root);
            listSafFiles(treeUri, vaultDocId, "", objects, prefix, 0, new int[]{0});
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("objects", objects);
        return out;
    }

    /* ---------------- roots ---------------- */

    private List<Root> allRoots() {
        List<Root> roots = new ArrayList<>();
        Root app = new Root();
        app.id = "app";
        app.kind = "android-app";
        app.label = "Vision app vault";
        app.addedAt = 0L;
        roots.add(app);
        roots.addAll(readStoredRoots());
        return roots;
    }

    private Root requireRoot(String rootId) {
        String id = String.valueOf(rootId == null ? "" : rootId).trim();
        if (id.isEmpty() || "app".equals(id)) {
            Root app = new Root();
            app.id = "app";
            app.kind = "android-app";
            app.label = "Vision app vault";
            return app;
        }
        for (Root root : readStoredRoots()) {
            if (id.equals(root.id)) {
                if (!hasPersistedAccess(root))
                    throw new SecurityException("Storage folder permission was revoked — choose the folder again");
                return root;
            }
        }
        throw new IllegalArgumentException("Unknown storage root: " + id);
    }

    private JSONObject rootInfo(Root root) {
        JSONObject out = new JSONObject();
        boolean available = true;
        String error = "";
        long used = 0;
        long total = 0;
        long free = 0;
        try {
            if ("android-app".equals(root.kind)) {
                File vault = appVaultDir();
                used = directorySize(vault);
                StatFs sf = new StatFs(appVaultBase().getAbsolutePath());
                total = sf.getTotalBytes();
                free = sf.getAvailableBytes();
            } else if (!hasPersistedAccess(root)) {
                available = false;
                error = "Folder permission was revoked — choose it again";
            } else {
                used = safVaultSize(root);
                File shared = Environment.getExternalStorageDirectory();
                File base = shared != null && shared.exists() ? shared : appVaultBase();
                StatFs sf = new StatFs(base.getAbsolutePath());
                total = sf.getTotalBytes();
                free = sf.getAvailableBytes();
            }
        } catch (Exception e) {
            available = false;
            error = safeMessage(e);
        }
        putQuiet(out, "id", root.id);
        putQuiet(out, "kind", root.kind);
        putQuiet(out, "label", root.label == null || root.label.trim().isEmpty() ? "Android folder" : root.label);
        putQuiet(out, "available", available);
        putQuiet(out, "persisted", true);
        putQuiet(out, "revoked", !available && "android-saf".equals(root.kind));
        putQuiet(out, "usedBytes", Math.max(0, used));
        putQuiet(out, "totalBytes", Math.max(0, total));
        putQuiet(out, "freeBytes", Math.max(0, free));
        if (!error.isEmpty())
            putQuiet(out, "error", error);
        return out;
    }

    private List<Root> readStoredRoots() {
        List<Root> roots = new ArrayList<>();
        String raw = prefs.getString(PREF_STORAGE_ROOTS, "");
        if (raw == null || raw.trim().isEmpty())
            return roots;
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null)
                    continue;
                Root root = Root.fromJson(obj);
                if (root.id == null || root.id.isEmpty() || !root.id.startsWith("saf-"))
                    continue;
                if (root.uri == null || root.uri.isEmpty() || !root.uri.startsWith("content://"))
                    continue;
                roots.add(root);
            }
        } catch (Exception ignored) {
            /* corrupted prefs are treated as no stored SAF roots */
        }
        return roots;
    }

    private void writeStoredRoots(List<Root> roots) {
        JSONArray arr = new JSONArray();
        for (Root root : roots)
            arr.put(root.toJson());
        prefs.edit().putString(PREF_STORAGE_ROOTS, arr.toString()).apply();
    }

    private boolean hasPersistedAccess(Root root) {
        if (root == null || root.uri == null || root.uri.isEmpty())
            return false;
        try {
            for (UriPermission perm : resolver.getPersistedUriPermissions()) {
                if (perm.getUri() != null
                        && root.uri.equals(perm.getUri().toString())
                        && perm.isReadPermission()
                        && perm.isWritePermission()) {
                    return true;
                }
            }
        } catch (Exception ignored) {
            /* treat as missing */
        }
        return false;
    }

    private File appVaultBase() {
        File external = context.getExternalFilesDir(null);
        if (external != null)
            return external;
        return context.getFilesDir();
    }

    private File appVaultDir() {
        File vault = new File(appVaultBase(), VAULT_DIR);
        if (!vault.exists())
            vault.mkdirs();
        return vault;
    }

    private File appVaultFile(String[] segments, boolean createParents) {
        File current = appVaultDir();
        for (int i = 0; i < segments.length - 1; i++) {
            current = new File(current, segments[i]);
            if (createParents && !current.exists())
                current.mkdirs();
        }
        return new File(current, segments[segments.length - 1]);
    }

    private static long directorySize(File dir) {
        if (dir == null || !dir.exists())
            return 0L;
        if (dir.isFile())
            return dir.length();
        File[] files = dir.listFiles();
        if (files == null)
            return 0L;
        long total = 0L;
        for (File file : files) {
            if (file.isDirectory())
                total += directorySize(file);
            else
                total += file.length();
        }
        return total;
    }

    /* ---------------- app-vault chunk I/O ---------------- */

    private static long writeFileChunk(File file, long offset, byte[] data) throws Exception {
        File parent = file.getParentFile();
        if (parent != null && !parent.exists())
            parent.mkdirs();
        try (RandomAccessFile raf = new RandomAccessFile(file, "rw")) {
            if (offset == 0)
                raf.setLength(0);
            raf.seek(offset);
            raf.write(data);
            return raf.length();
        }
    }

    private static int readFileChunk(File file, long offset, byte[] buffer) throws Exception {
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            long length = raf.length();
            if (offset >= length)
                return 0;
            raf.seek(offset);
            int want = (int) Math.min((long) buffer.length, length - offset);
            if (want <= 0)
                return 0;
            raf.readFully(buffer, 0, want);
            return want;
        }
    }

    private void listAppFiles(File dir, String prefix, JSONArray out, String filterPrefix) {
        if (out.length() >= MAX_LIST_OBJECTS)
            return;
        File[] files = dir.listFiles();
        if (files == null)
            return;
        for (File file : files) {
            if (out.length() >= MAX_LIST_OBJECTS)
                return;
            String key = prefix.isEmpty() ? file.getName() : prefix + "/" + file.getName();
            if (file.isDirectory()) {
                listAppFiles(file, key, out, filterPrefix);
            } else if (filterPrefix == null || filterPrefix.isEmpty() || key.startsWith(filterPrefix)) {
                JSONObject item = new JSONObject();
                putQuiet(item, "key", key);
                putQuiet(item, "size", file.length());
                putQuiet(item, "updatedAt", file.lastModified());
                out.put(item);
            }
        }
    }

    /* ---------------- SAF chunk I/O ---------------- */

    private String requireSafVaultDocId(Root root) throws Exception {
        if (!hasPersistedAccess(root))
            throw new SecurityException("Storage folder permission was revoked — choose the folder again");
        if (root.docId != null && !root.docId.isEmpty()) {
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(root.uri), root.docId);
            if (safDocumentExists(docUri))
                return root.docId;
        }
        String docId = ensureSafVault(root);
        if (!docId.equals(root.docId)) {
            root.docId = docId;
            List<Root> roots = readStoredRoots();
            for (int i = 0; i < roots.size(); i++) {
                if (root.id.equals(roots.get(i).id)) {
                    roots.get(i).docId = docId;
                    break;
                }
            }
            writeStoredRoots(roots);
        }
        return docId;
    }

    private boolean safDocumentExists(Uri docUri) {
        try (Cursor c = resolver.query(docUri, new String[]{Document.COLUMN_DOCUMENT_ID}, null, null, null)) {
            return c != null && c.moveToFirst();
        } catch (Exception ignored) {
            return false;
        }
    }

    private String ensureSafVault(Root root) throws Exception {
        Uri treeUri = Uri.parse(root.uri);
        String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
        String existing = findSafChild(treeUri, treeDocId, VAULT_DIR, true);
        if (existing != null)
            return existing;
        Uri rootDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, treeDocId);
        Uri created = DocumentsContract.createDocument(resolver, rootDocUri, Document.MIME_TYPE_DIR, VAULT_DIR);
        if (created == null) {
            existing = findSafChild(treeUri, treeDocId, VAULT_DIR, true);
            if (existing != null)
                return existing;
            throw new IllegalStateException("Could not create " + VAULT_DIR + " in the selected folder");
        }
        return DocumentsContract.getDocumentId(created);
    }

    private String safTreeLabel(Uri treeUri) {
        try {
            String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, treeDocId);
            try (Cursor c = resolver.query(docUri, new String[]{Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    String name = c.getString(0);
                    if (name != null && !name.trim().isEmpty())
                        return name.trim();
                }
            }
            if (treeDocId != null && !treeDocId.isEmpty()) {
                int idx = treeDocId.lastIndexOf(':');
                String fallback = idx >= 0 ? treeDocId.substring(idx + 1) : treeDocId;
                if (!fallback.trim().isEmpty())
                    return fallback.trim();
            }
        } catch (Exception ignored) {
            /* fall back to a generic label */
        }
        return "Android folder";
    }

    private String safVaultDocId(Root root) throws Exception {
        return requireSafVaultDocId(root);
    }

    private long safVaultSize(Root root) throws Exception {
        Uri treeUri = Uri.parse(root.uri);
        String vaultDocId = safVaultDocId(root);
        return safSizeRecursive(treeUri, vaultDocId, 0, new int[]{0});
    }

    private long safSizeRecursive(Uri treeUri, String parentDocId, int depth, int[] visited) throws Exception {
        if (depth > MAX_SAF_DEPTH || visited[0] >= MAX_LIST_OBJECTS)
            return 0L;
        long total = 0L;
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] cols = new String[]{
                Document.COLUMN_DOCUMENT_ID,
                Document.COLUMN_DISPLAY_NAME,
                Document.COLUMN_MIME_TYPE,
                Document.COLUMN_SIZE
        };
        try (Cursor c = resolver.query(childrenUri, cols, null, null, null)) {
            if (c == null)
                return 0L;
            while (c.moveToNext() && visited[0] < MAX_LIST_OBJECTS) {
                visited[0]++;
                String docId = c.getString(0);
                String mime = c.getString(2);
                if (Document.MIME_TYPE_DIR.equals(mime)) {
                    total += safSizeRecursive(treeUri, docId, depth + 1, visited);
                } else {
                    total += Math.max(0L, c.isNull(3) ? 0L : c.getLong(3));
                }
            }
        }
        return total;
    }

    private long writeSafChunk(Root root, String[] segments, long offset, byte[] data) throws Exception {
        Uri treeUri = Uri.parse(root.uri);
        String vaultDocId = safVaultDocId(root);
        String docId = ensureSafFile(treeUri, vaultDocId, segments);
        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
        ErrnoException pwriteError = null;
        ParcelFileDescriptor pfd = null;
        try {
            if (offset == 0) {
                try {
                    pfd = resolver.openFileDescriptor(docUri, "rwt");
                } catch (Exception ignored) {
                    pfd = resolver.openFileDescriptor(docUri, "rw");
                }
            } else {
                pfd = resolver.openFileDescriptor(docUri, "rw");
            }
            if (pfd == null)
                throw new IllegalStateException("Could not open the selected document for writing");
            FileDescriptor fd = pfd.getFileDescriptor();
            if (offset == 0) {
                try {
                    Os.ftruncate(fd, 0);
                } catch (Exception ignored) {
                    /* rwt already truncated where supported */
                }
            }
            int written = 0;
            while (written < data.length) {
                int n = Os.pwrite(fd, data, written, data.length - written, offset + written);
                if (n <= 0)
                    throw new IllegalStateException("Storage provider rejected the write");
                written += n;
            }
            long size = pfd.getStatSize();
            if (size < offset + data.length)
                size = offset + data.length;
            return size;
        } catch (ErrnoException e) {
            pwriteError = e;
        } finally {
            if (pfd != null) {
                try {
                    pfd.close();
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
        }
        if (pwriteError != null) {
            // Some document providers hand out non-seekable descriptors. Fall
            // back to sequential streams where the write position allows it.
            if (offset == 0) {
                try (OutputStream out = resolver.openOutputStream(docUri, "wt")) {
                    if (out == null)
                        throw new IllegalStateException("Could not open the selected document for writing");
                    out.write(data);
                    out.flush();
                }
                return data.length;
            }
            SafEntry entry = findSafFile(root, segments);
            long currentSize = entry != null ? entry.size : -1L;
            if (currentSize >= 0 && offset == currentSize) {
                OutputStream stream = null;
                try {
                    stream = resolver.openOutputStream(docUri, "wa");
                } catch (Exception ignored) {
                    stream = null;
                }
                if (stream == null) {
                    try {
                        stream = resolver.openOutputStream(docUri, "a");
                    } catch (Exception ignored) {
                        stream = null;
                    }
                }
                if (stream != null) {
                    try (OutputStream out = stream) {
                        out.write(data);
                        out.flush();
                    }
                    return offset + data.length;
                }
            }
            throw new IllegalStateException("Storage provider does not support random-access writes: " + safeMessage(pwriteError));
        }
        throw new IllegalStateException("Storage provider rejected the write");
    }

    private int readSafChunk(Root root, String[] segments, long offset, byte[] buffer, long[] sizeOut) throws Exception {
        Uri treeUri = Uri.parse(root.uri);
        SafEntry entry = findSafFile(root, segments);
        if (entry == null)
            throw new IllegalStateException("Storage object not found: " + joinSegments(segments));
        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, entry.docId);
        ParcelFileDescriptor pfd = null;
        ErrnoException preadError = null;
        int total = 0;
        try {
            pfd = resolver.openFileDescriptor(docUri, "r");
            if (pfd == null)
                throw new IllegalStateException("Could not open the selected document for reading");
            FileDescriptor fd = pfd.getFileDescriptor();
            long statSize = pfd.getStatSize();
            if (statSize < 0)
                statSize = entry.size >= 0 ? entry.size : -1;
            sizeOut[0] = statSize;
            if (statSize >= 0 && offset >= statSize)
                return 0;
            while (total < buffer.length) {
                int n = Os.pread(fd, buffer, total, buffer.length - total, offset + total);
                if (n <= 0)
                    break;
                total += n;
            }
            return total;
        } catch (ErrnoException e) {
            preadError = e;
        } finally {
            if (pfd != null) {
                try {
                    pfd.close();
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
        }
        if (preadError != null) {
            // Fall back to a sequential input stream for providers without
            // seekable file descriptors.
            if (sizeOut[0] < 0)
                sizeOut[0] = entry.size;
            if (sizeOut[0] >= 0 && offset >= sizeOut[0])
                return 0;
            try (InputStream in = resolver.openInputStream(docUri)) {
                if (in == null)
                    throw new IllegalStateException("Could not open the selected document for reading");
                long skipped = 0;
                while (skipped < offset) {
                    long n = in.skip(offset - skipped);
                    if (n > 0) {
                        skipped += n;
                        continue;
                    }
                    if (in.read() < 0)
                        return 0;
                    skipped++;
                }
                int read = 0;
                while (read < buffer.length) {
                    int n = in.read(buffer, read, buffer.length - read);
                    if (n <= 0)
                        break;
                    read += n;
                }
                return read;
            }
        }
        return total;
    }

    private String ensureSafFile(Uri treeUri, String vaultDocId, String[] segments) throws Exception {
        String parentDocId = vaultDocId;
        for (int i = 0; i < segments.length - 1; i++) {
            String next = findSafChild(treeUri, parentDocId, segments[i], true);
            if (next == null) {
                Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId);
                Uri created = DocumentsContract.createDocument(resolver, parentUri, Document.MIME_TYPE_DIR, segments[i]);
                if (created == null)
                    throw new IllegalStateException("Could not create folder " + segments[i]);
                next = DocumentsContract.getDocumentId(created);
            }
            parentDocId = next;
        }
        String fileName = segments[segments.length - 1];
        String existing = findSafChild(treeUri, parentDocId, fileName, false);
        if (existing != null)
            return existing;
        Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId);
        Uri created = DocumentsContract.createDocument(resolver, parentUri, "application/octet-stream", fileName);
        if (created == null)
            throw new IllegalStateException("Could not create document " + fileName);
        return DocumentsContract.getDocumentId(created);
    }

    private String findSafChild(Uri treeUri, String parentDocId, String name, boolean wantDir) throws Exception {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] cols = new String[]{
                Document.COLUMN_DOCUMENT_ID,
                Document.COLUMN_DISPLAY_NAME,
                Document.COLUMN_MIME_TYPE
        };
        try (Cursor c = resolver.query(childrenUri, cols, null, null, null)) {
            if (c == null)
                return null;
            while (c.moveToNext()) {
                String display = c.getString(1);
                String mime = c.getString(2);
                boolean isDir = Document.MIME_TYPE_DIR.equals(mime);
                if (wantDir == isDir && name.equals(display))
                    return c.getString(0);
            }
        }
        return null;
    }

    private static final class SafEntry {
        String docId;
        long size;
        long updatedAt;
    }

    private SafEntry findSafFile(Root root, String[] segments) throws Exception {
        Uri treeUri = Uri.parse(root.uri);
        String parentDocId = safVaultDocId(root);
        for (int i = 0; i < segments.length - 1; i++) {
            parentDocId = findSafChild(treeUri, parentDocId, segments[i], true);
            if (parentDocId == null)
                return null;
        }
        String fileName = segments[segments.length - 1];
        String docId = findSafChild(treeUri, parentDocId, fileName, false);
        if (docId == null)
            return null;
        SafEntry entry = new SafEntry();
        entry.docId = docId;
        entry.size = 0L;
        entry.updatedAt = 0L;
        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
        String[] cols = new String[]{Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED};
        try (Cursor c = resolver.query(docUri, cols, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                entry.size = c.isNull(0) ? 0L : c.getLong(0);
                entry.updatedAt = c.isNull(1) ? 0L : c.getLong(1);
            }
        }
        return entry;
    }

    private void listSafFiles(Uri treeUri, String parentDocId, String prefix, JSONArray out,
                              String filterPrefix, int depth, int[] visited) throws Exception {
        if (depth > MAX_SAF_DEPTH || visited[0] >= MAX_LIST_OBJECTS)
            return;
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] cols = new String[]{
                Document.COLUMN_DOCUMENT_ID,
                Document.COLUMN_DISPLAY_NAME,
                Document.COLUMN_MIME_TYPE,
                Document.COLUMN_SIZE,
                Document.COLUMN_LAST_MODIFIED
        };
        try (Cursor c = resolver.query(childrenUri, cols, null, null, null)) {
            if (c == null)
                return;
            while (c.moveToNext() && visited[0] < MAX_LIST_OBJECTS) {
                visited[0]++;
                String docId = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                String key = prefix.isEmpty() ? name : prefix + "/" + name;
                if (Document.MIME_TYPE_DIR.equals(mime)) {
                    listSafFiles(treeUri, docId, key, out, filterPrefix, depth + 1, visited);
                } else if (filterPrefix == null || filterPrefix.isEmpty() || key.startsWith(filterPrefix)) {
                    JSONObject item = new JSONObject();
                    putQuiet(item, "key", key);
                    putQuiet(item, "size", c.isNull(3) ? 0L : c.getLong(3));
                    putQuiet(item, "updatedAt", c.isNull(4) ? 0L : c.getLong(4));
                    out.put(item);
                }
            }
        }
    }

    /* ---------------- validation / JSON helpers ---------------- */

    private static String[] safeSegments(String rawKey) {
        String key = rawKey == null ? "" : rawKey.trim();
        if (key.isEmpty())
            throw new IllegalArgumentException("storage key is required");
        if (key.length() > 512)
            throw new IllegalArgumentException("storage key is too long");
        String[] parts = key.split("/");
        if (parts.length == 0 || parts.length > MAX_KEY_SEGMENTS)
            throw new IllegalArgumentException("storage key has too many path segments");
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part))
                throw new IllegalArgumentException("invalid storage key");
            if (part.length() > MAX_KEY_PART_CHARS)
                throw new IllegalArgumentException("storage key segment is too long");
            if (!KEY_PART.matcher(part).matches())
                throw new IllegalArgumentException("storage key may only use letters, digits, dot, dash and underscore");
        }
        return parts;
    }

    private static String joinSegments(String[] segments) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < segments.length; i++) {
            if (i > 0)
                sb.append('/');
            sb.append(segments[i]);
        }
        return sb.toString();
    }

    private static String optString(JSONObject obj, String key, String fallback) {
        if (obj == null || !obj.has(key) || obj.isNull(key))
            return fallback;
        String value = obj.optString(key, fallback);
        return value == null ? fallback : value;
    }

    private static void putQuiet(JSONObject obj, String key, Object value) {
        try {
            obj.put(key, value);
        } catch (Exception ignored) {
            /* JSONObject.put only fails on NaN/infinite or invalid keys */
        }
    }

    private static String safeMessage(Exception e) {
        if (e == null)
            return "Storage operation failed";
        String msg = e.getMessage();
        return msg == null || msg.trim().isEmpty() ? e.getClass().getSimpleName() : msg;
    }
}
