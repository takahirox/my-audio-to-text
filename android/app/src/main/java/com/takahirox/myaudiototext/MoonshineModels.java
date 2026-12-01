package com.takahirox.myaudiototext;

import android.content.Context;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

final class MoonshineModels {
    static final String JAPANESE = "moonshine-small-ja";
    static final String ENGLISH = "moonshine-medium-en";
    private final Context app;
    private final LocalAssets assets;
    private final Executor worker = Executors.newSingleThreadExecutor();
    private final ConcurrentHashMap<String, AtomicBoolean> jobs = new ConcurrentHashMap<>();

    private record Asset(String name, String url, long bytes, String sha256) {}

    MoonshineModels(Context app, LocalAssets assets) {
        this.app = app;
        this.assets = assets;
    }

    File directory(String model) {
        if (!JAPANESE.equals(model) && !ENGLISH.equals(model)) throw new IllegalArgumentException("Unknown Moonshine model.");
        return new File(app.getFilesDir(), "asr/" + model);
    }

    void cancel(String ticket) {
        var job = jobs.get(ticket);
        if (job != null) {
            job.set(true);
            assets.clear();
        }
    }

    void cancelAll() { jobs.values().forEach(job -> job.set(true)); }

    void process(String action, String model, String ticket, Consumer<JSONObject> progress, Consumer<JSONObject> done) {
        File directory = directory(model);
        if (!List.of("inspect", "prepare", "remove").contains(action)) throw new IllegalArgumentException("Unknown model action.");
        var canceled = new AtomicBoolean();
        if (jobs.putIfAbsent(ticket, canceled) != null) throw new IllegalArgumentException("Model operation already exists.");
        worker.execute(() -> {
            long total = 0, cached = 0;
            JSONObject result;
            try {
                List<Asset> files = readManifest(model);
                total = files.stream().mapToLong(Asset::bytes).sum();
                if (action.equals("prepare")) Files.createDirectories(directory.toPath());
                for (Asset asset : files) {
                    requireActive(canceled);
                    File target = new File(directory, asset.name());
                    File partial = new File(directory, asset.name() + ".part");
                    Files.deleteIfExists(partial.toPath());
                    if (action.equals("remove")) { Files.deleteIfExists(target.toPath()); continue; }
                    if (target.isFile()) {
                        boolean valid;
                        try (var input = Files.newInputStream(target.toPath())) {
                            verify(input, OutputStream.nullOutputStream(), asset, canceled, ignored -> {});
                            valid = true;
                        } catch (IOException error) {
                            requireActive(canceled);
                            valid = false;
                        }
                        if (valid) { cached += asset.bytes(); continue; }
                        Files.delete(target.toPath());
                    }
                    if (!action.equals("prepare")) continue;
                    long complete = cached, size = total;
                    progress.accept(view("Downloading", complete, size, complete, ""));
                    var response = assets.download(asset.url());
                    try (var input = response.getData()) {
                        if (response.getStatusCode() != 200) throw new IOException("Source unavailable for " + asset.name() + ".");
                        try (var output = Files.newOutputStream(partial.toPath())) {
                            verify(input, output, asset, canceled, bytes ->
                                progress.accept(view("Downloading", complete + bytes, size, complete, "")));
                        }
                        requireActive(canceled);
                        Files.move(partial.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE);
                    } finally { Files.deleteIfExists(partial.toPath()); }
                    cached += asset.bytes();
                }
                requireActive(canceled);
                result = view(cached == total ? "Ready" : "Not downloaded", cached, total, cached, "");
            } catch (IOException | JSONException | RuntimeException error) {
                result = view(canceled.get() ? "Canceled" : "Error", cached, total, cached,
                    canceled.get() ? "Model preparation canceled. Retry to finish." : error.getMessage() + " Retry model preparation.");
            } finally { jobs.remove(ticket, canceled); }
            done.accept(result);
        });
    }

    private List<Asset> readManifest(String model) throws IOException, JSONException {
        try (var data = app.getAssets().open("extension/" + model + "-assets.json")) {
            var files = new JSONObject(new String(data.readAllBytes(), StandardCharsets.UTF_8)).getJSONArray("files");
            List<Asset> entries = new ArrayList<>();
            for (int i = 0; i < files.length(); i++) {
                var file = files.getJSONObject(i);
                String name = file.getString("path");
                if (!name.matches("[\\w.-]+") || name.equals(".") || name.equals("..")) {
                    throw new IOException("Invalid Moonshine asset path.");
                }
                entries.add(new Asset(name, file.getString("sourceURL"), file.getLong("bytes"), file.getString("sha256")));
            }
            return entries;
        }
    }

    private static void verify(InputStream input, OutputStream output, Asset asset, AtomicBoolean canceled,
            java.util.function.LongConsumer progress) throws IOException {
        MessageDigest digest;
        try { digest = MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
        byte[] buffer = new byte[64 * 1024];
        long bytes = 0, reported = 0;
        for (int count; (count = input.read(buffer)) != -1;) {
            requireActive(canceled);
            bytes += count;
            if (bytes > asset.bytes()) throw new IOException("Incorrect size for " + asset.name() + ".");
            digest.update(buffer, 0, count);
            output.write(buffer, 0, count);
            if (bytes - reported >= 1024 * 1024) { progress.accept(bytes); reported = bytes; }
        }
        StringBuilder hash = new StringBuilder(64);
        for (byte value : digest.digest()) hash.append(String.format(Locale.ROOT, "%02x", value & 255));
        if (bytes != asset.bytes() || !asset.sha256().contentEquals(hash)) {
            throw new IOException("Verification failed for " + asset.name() + ".");
        }
    }

    private static void requireActive(AtomicBoolean canceled) throws IOException {
        if (canceled.get()) throw new IOException("Model preparation canceled.");
    }

    private static JSONObject view(String state, long bytes, long total, long cached, String error) {
        try {
            return new JSONObject().put("state", state).put("downloadedBytes", bytes).put("totalBytes", total)
                .put("cachedBytes", cached).put("error", error);
        } catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }
}
