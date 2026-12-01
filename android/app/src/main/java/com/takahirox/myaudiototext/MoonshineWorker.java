package com.takahirox.myaudiototext;

import ai.moonshine.voice.JNI;
import ai.moonshine.voice.Transcriber;
import ai.moonshine.voice.TranscriberOption;
import ai.moonshine.voice.TranscriptEvent;
import ai.moonshine.voice.TranscriptLine;
import android.util.Base64;
import java.io.File;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

// One session-owned native executor implements the same message contract as the
// browser Moonshine Worker. No Android speech service or SDK downloader is used.
final class MoonshineWorker {
    private static final int SAMPLE_RATE = 16_000;
    private static final int STREAM_SAMPLES = SAMPLE_RATE * 30;
    private final File directory;
    private final boolean japanese;
    private final Consumer<JSONObject> send;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Map<Long, Integer> ids = new HashMap<>();
    private volatile boolean closed;
    private Transcriber transcriber;
    private int session = -1, stream = -1, samples, nextId;

    MoonshineWorker(File directory, boolean japanese, Consumer<JSONObject> send) {
        this.directory = directory;
        this.japanese = japanese;
        this.send = send;
    }

    void post(JSONObject data) {
        executor.execute(() -> {
            if (closed) return;
            try {
                String type = data.getString("type");
                if ("load".equals(type)) load();
                else if ("start".equals(type)) {
                    session = data.getInt("session");
                    nextId = 0;
                    open();
                } else if (session == data.getInt("session")) {
                    if ("audio".equals(type)) {
                        acceptFrame(data.getString("audio"));
                        emit("consumed", "sequence", data.getInt("sequence"));
                    } else if ("stop".equals(type)) {
                        finish();
                        emit("stopped");
                    }
                }
            } catch (RuntimeException | LinkageError | JSONException failure) {
                emit("error", "message", "Android Moonshine could not process the graph. " + failure.getMessage());
                release();
            }
        });
    }

    private void load() {
        List<TranscriberOption> options = new ArrayList<>(List.of(
            new TranscriberOption("identify_speakers", "false"), new TranscriberOption("return_audio_data", "false")));
        if (japanese) options.add(new TranscriberOption("max_tokens_per_second", "13"));
        transcriber = new Transcriber(options);
        transcriber.loadFromFiles(directory.getAbsolutePath(), japanese
            ? JNI.MOONSHINE_MODEL_ARCH_SMALL_STREAMING : JNI.MOONSHINE_MODEL_ARCH_MEDIUM_STREAMING);
        transcriber.addListener(event -> {
            if (event instanceof TranscriptEvent.LineStarted partial) line(partial.line, false);
            else if (event instanceof TranscriptEvent.LineTextChanged partial) line(partial.line, false);
            else if (event instanceof TranscriptEvent.LineCompleted finalLine) line(finalLine.line, true);
            else if (event instanceof TranscriptEvent.Error error) throw new IllegalStateException(error.cause);
        });
        emit("configuration", "backend", "Android CPU (Moonshine 0.1.6)",
            "model", japanese ? "small-streaming-ja/quantized_26_08_23" : "medium-streaming-en/quantized_26_07_30");
        emit("ready");
    }

    private void line(TranscriptLine line, boolean complete) {
        if (!complete && line.isComplete) return;
        int id = ids.computeIfAbsent(line.id, ignored -> nextId++);
        String text = complete ? line.text.strip() : line.text;
        emit(complete && !text.isEmpty() ? "final" : "partial", "id", id, "text", text);
    }

    private void open() {
        stream = transcriber.createStream();
        if (stream < 0) throw new IllegalStateException("Stream initialization failed.");
        transcriber.startStream(stream);
        samples = 0;
        ids.clear();
    }

    private void acceptFrame(String encoded) {
        var bytes = ByteBuffer.wrap(Base64.decode(encoded, Base64.NO_WRAP)).order(ByteOrder.LITTLE_ENDIAN);
        if (bytes.remaining() > 1600 * Float.BYTES || bytes.remaining() % Float.BYTES != 0) {
            throw new IllegalArgumentException("Invalid PCM frame.");
        }
        var frame = new float[bytes.remaining() / Float.BYTES];
        bytes.asFloatBuffer().get(frame);
        int first = Math.min(frame.length, STREAM_SAMPLES - samples);
        transcriber.addAudioToStream(stream, first == frame.length ? frame : Arrays.copyOf(frame, first), SAMPLE_RATE);
        samples += first;
        if (samples >= STREAM_SAMPLES) {
            finish();
            open();
        }
        if (first < frame.length) {
            transcriber.addAudioToStream(stream, Arrays.copyOfRange(frame, first, frame.length), SAMPLE_RATE);
            samples = frame.length - first;
        }
    }

    private void finish() {
        if (stream < 0) return;
        try { transcriber.stopStream(stream); }
        finally { transcriber.freeStream(stream); stream = -1; }
    }

    private void emit(String type, Object... fields) {
        if (closed) return;
        try {
            var event = new JSONObject().put("type", type);
            if (session >= 0) event.put("session", session);
            for (int i = 0; i < fields.length; i += 2) event.put((String) fields[i], fields[i + 1]);
            send.accept(event);
        } catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    private void release() {
        if (transcriber == null) return;
        try { if (stream >= 0) transcriber.freeStream(stream); }
        finally { transcriber.close(); transcriber = null; stream = -1; }
    }

    void close() {
        closed = true;
        executor.execute(this::release);
        executor.shutdown();
    }
}
