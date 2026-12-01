package com.takahirox.myaudiototext;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class LocalAssets {
    static final String DOMAIN = "local-graph.invalid";
    static final String PAGE = "https://" + DOMAIN + "/desktop/management.html";
    private static final String POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; "
        + "worker-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
        + "media-src blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
    private static final Map<String, String> TYPES = Map.ofEntries(
        Map.entry("html", "text/html"), Map.entry("js", "text/javascript"),
        Map.entry("mjs", "text/javascript"), Map.entry("css", "text/css"),
        Map.entry("wasm", "application/wasm"), Map.entry("json", "application/json"),
        Map.entry("png", "image/png"), Map.entry("svg", "image/svg+xml"),
        Map.entry("txt", "text/plain"), Map.entry("jinja", "text/plain"),
        Map.entry("gz", "application/gzip"));

    private final AssetManager assets;
    private final JSONObject catalog;
    private Map<String, Long> active = Map.of();
    private final Set<HttpURLConnection> transfers = new HashSet<>();
    private long generation;

    LocalAssets(AssetManager assets) {
        this.assets = assets;
        try (InputStream input = assets.open("model-sources.json")) {
            catalog = new JSONObject(new String(input.readAllBytes(), StandardCharsets.UTF_8));
        } catch (IOException | JSONException error) {
            throw new IllegalStateException("The APK has no model source catalog.", error);
        }
    }

    synchronized void allow(JSONArray keys) throws JSONException {
        Map<String, Long> sources = new HashMap<>();
        for (int i = 0; i < keys.length(); i++) {
            JSONObject model = catalog.getJSONObject(keys.getString(i));
            for (var urls = model.keys(); urls.hasNext();) {
                String url = urls.next();
                sources.put(url, model.getLong(url));
            }
        }
        clear();
        active = sources;
    }

    void clear() {
        Set<HttpURLConnection> closing;
        synchronized (this) {
            generation++;
            active = Map.of();
            closing = new HashSet<>(transfers);
            transfers.clear();
        }
        // disconnect can block in a network read. Keep it off the UI thread.
        if (!closing.isEmpty()) new Thread(() -> closing.forEach(HttpURLConnection::disconnect),
            "Cancel model transfers").start();
    }

    WebResourceResponse intercept(WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!"GET".equals(request.getMethod()) || !"https".equals(uri.getScheme())
                || !DOMAIN.equals(uri.getEncodedAuthority())) return missing();
        String path = uri.getPath();
        if ("/model-asset".equals(path)) {
            if (request.isForMainFrame() || !uri.getQueryParameterNames().equals(Set.of("source"))
                    || uri.getQueryParameters("source").size() != 1) return missing();
            return download(uri.getQueryParameter("source"));
        }
        if (uri.getEncodedQuery() != null || path == null || !path.matches("/(desktop|extension|web|android)/[\\w./-]+")
                || path.contains("..")) return missing();
        String type = TYPES.get(path.substring(path.lastIndexOf('.') + 1));
        if (type == null) return missing();
        String asset = path.substring(1);
        if (asset.endsWith(".tar.gz")) asset = asset.substring(0, asset.length() - 7) + ".tgz";
        try {
            // Open JTalk receives a Blob URL backed by previously verified voice data.
            String policy = "/web/kokoro-worker.js".equals(path)
                ? POLICY.replace("connect-src 'self'", "connect-src 'self' blob:") : POLICY;
            return response(type, 200, "OK", Map.of(
                "Content-Security-Policy", policy,
                "Cross-Origin-Opener-Policy", "same-origin",
                "Cross-Origin-Embedder-Policy", "require-corp",
                "Cross-Origin-Resource-Policy", "same-origin",
                "X-Content-Type-Options", "nosniff"), assets.open(asset));
        } catch (IOException error) { return missing(); }
    }

    WebResourceResponse download(String source) {
        if (source == null) return missing();
        final long length, ticket;
        synchronized (this) {
            Long size = active.get(source);
            if (size == null) return missing();
            length = size;
            ticket = generation;
        }
        URI upstream = URI.create(source);
        for (int remaining = 5; remaining > 0; remaining--) {
            HttpURLConnection connection = null;
            boolean handedOff = false;
            try {
                connection = (HttpURLConnection) upstream.toURL().openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(15000);
                connection.setRequestProperty("Accept-Encoding", "identity");
                synchronized (this) {
                    if (ticket != generation) return missing();
                    transfers.add(connection);
                }
                int status = connection.getResponseCode();
                if (status == 200) {
                    var stream = new Transfer(connection, length);
                    handedOff = true;
                    return response("application/octet-stream", 200, "OK", Map.of(
                        "Cache-Control", "no-store", "Content-Length", String.valueOf(length),
                        "Cross-Origin-Resource-Policy", "same-origin"), stream);
                }
                String location = connection.getHeaderField("Location");
                if (location == null || !Set.of(301, 302, 303, 307, 308).contains(status)) break;
                URI next = upstream.resolve(location);
                if (!allowedRedirect(upstream, next)) break;
                upstream = next;
            } catch (IOException | IllegalArgumentException error) {
                break;
            } finally {
                if (connection != null && !handedOff) disconnect(connection);
            }
        }
        return response("text/plain", 502, "Model source unavailable", Map.of(), InputStream.nullInputStream());
    }

    static boolean allowedRedirect(URI from, URI to) {
        String next = to.getHost();
        return "https".equals(to.getScheme()) && next != null && to.getUserInfo() == null
            && to.getPort() == -1 && to.getFragment() == null
            && (next.equals(from.getHost()) || ("huggingface.co".equals(from.getHost())
                && (next.endsWith(".huggingface.co") || next.endsWith(".hf.co"))));
    }

    private void disconnect(HttpURLConnection connection) {
        synchronized (this) { transfers.remove(connection); }
        connection.disconnect();
    }

    private final class Transfer extends FilterInputStream {
        private final HttpURLConnection connection;
        private long remaining;

        Transfer(HttpURLConnection connection, long length) throws IOException {
            super(connection.getInputStream());
            this.connection = connection;
            remaining = length;
        }

        @Override public int read() throws IOException {
            int value = super.read();
            if (value != -1 && --remaining < 0) throw new IOException("Oversized model asset.");
            return value;
        }

        @Override public int read(byte[] bytes, int offset, int size) throws IOException {
            int count = super.read(bytes, offset, (int) Math.min(size, remaining + 1));
            if (count > 0 && (remaining -= count) < 0) throw new IOException("Oversized model asset.");
            return count;
        }

        @Override public void close() throws IOException {
            try { super.close(); }
            finally { disconnect(connection); }
        }
    }

    private static WebResourceResponse missing() {
        return response("text/plain", 404, "Not Found", Map.of(), new ByteArrayInputStream(new byte[0]));
    }

    private static WebResourceResponse response(String type, int status, String reason,
            Map<String, String> headers, InputStream stream) {
        return new WebResourceResponse(type, type.startsWith("text/") || type.equals("application/json")
            ? "UTF-8" : null, status, reason, headers, stream);
    }
}
