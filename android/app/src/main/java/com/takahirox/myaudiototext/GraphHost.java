package com.takahirox.myaudiototext;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class GraphHost {
    static GraphHost get(Context context) {
        return ((GraphApplication) context.getApplicationContext()).graphHost();
    }

    private final Context app;
    private final MutableContextWrapper webContext;
    private final LocalAssets assets;
    private final FloatingPanels panels;
    private final MoonshineModels models;
    private final Map<String, MoonshineWorker> inference = new HashMap<>();
    private final AudioManager audio;
    private final Handler main = new Handler(Looper.getMainLooper());
    private WebView web;
    private MainActivity activity;
    private VoiceKeyboard keyboard;
    private AudioFocusRequest focus;
    private String session = "";
    private String phase = "idle";
    private boolean keyboardSession, focused, selecting, ready;
    private String status = "";
    private PendingMic pendingMic;
    private RecordingService recording, playback;
    private record PendingPlayback(String session, int request) {}
    private PendingPlayback pendingPlayback;

    GraphHost(Context app) {
        this.app = app;
        webContext = new MutableContextWrapper(app);
        assets = new LocalAssets(app.getAssets());
        panels = new FloatingPanels(app);
        models = new MoonshineModels(app, assets);
        audio = app.getSystemService(AudioManager.class);
        var workers = ServiceWorkerController.getInstance();
        workers.getServiceWorkerWebSettings().setAllowContentAccess(false);
        workers.getServiceWorkerWebSettings().setAllowFileAccess(false);
        workers.setServiceWorkerClient(new ServiceWorkerClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                return assets.intercept(request);
            }
        });
    }

    private void ensureWeb() {
        if (web != null) return;
        web = new WebView(webContext);
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true);
        var settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Bridge(), "AndroidHost");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assets.intercept(request);
            }

            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                teardown("Android WebView closed the graph. Reopen the app and retry.");
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }

            @Override public boolean onShowFileChooser(WebView view, android.webkit.ValueCallback<Uri[]> result,
                    FileChooserParams params) {
                if (activity == null || !isMainPage(view)) return false;
                activity.importGraph(result);
                return true;
            }
        });
        web.loadUrl(LocalAssets.PAGE);
    }

    private boolean isMainPage(WebView view) {
        return view != null && LocalAssets.PAGE.equals(view.getUrl());
    }

    void attach(MainActivity owner, FrameLayout root) {
        activity = owner;
        webContext.setBaseContext(owner);
        ensureWeb();
        if (web.getParent() instanceof FrameLayout previous) previous.removeView(web);
        root.addView(web, 0, new FrameLayout.LayoutParams(-1, -1));
        refreshPresentation();
    }

    void activityVisibilityChanged() { refreshPresentation(); }

    void detach(MainActivity owner) {
        if (activity != owner) return;
        activity = null;
        if (web != null && web.getParent() instanceof FrameLayout root) root.removeView(web);
        webContext.setBaseContext(app);
        if (!owner.isChangingConfigurations() && (!keyboardSession || "idle".equals(phase))) teardown("");
        refreshPresentation();
    }

    private void teardown(String message) {
        models.cancelAll();
        releaseInference();
        assets.clear();
        stopMic();
        stopPlayback();
        releaseAudioFocus();
        panels.clear();
        session = "";
        phase = "idle";
        ready = focused = selecting = keyboardSession = false;
        status = message;
        if (web != null) {
            if (web.getParent() instanceof FrameLayout root) root.removeView(web);
            var old = web;
            web = null;
            old.destroy();
        }
        if (activity != null) attach(activity, activity.root);
        refreshKeyboard();
    }

    void attachKeyboard(VoiceKeyboard owner) { keyboard = owner; refreshKeyboard(); }

    void keyboardVisible() { ensureWeb(); }

    void detachKeyboard(VoiceKeyboard owner) {
        if (keyboard != owner) return;
        keyboard = null;
        if (keyboardSession) cancel("Voice keyboard closed.");
    }

    void keyboardAction(String action) {
        ensureWeb();
        if (!ready) {
            status = "Opening voice typing… Press Start when ready.";
            refreshKeyboard();
            return;
        }
        if ("start".equals(action)) keyboardSession = true;
        if ("cancel".equals(action) && !session.isEmpty()) { cancel(""); return; }
        event("keyboard", action);
    }

    void selectionChanged(VoiceKeyboard owner) {
        if (keyboard == owner && keyboardSession && selecting) event("selection", owner.selectedText());
    }

    void connectionChanged(VoiceKeyboard owner) {
        if (keyboard == owner && focused && owner.hasVoiceConnection()) event("focusedInput", session);
    }

    private void refreshKeyboard() {
        if (keyboard != null) keyboard.update(phase, status);
    }

    private void refreshPresentation() {
        FrameLayout root = activity != null && activity.visible ? activity.root : null;
        panels.present(root);
    }

    void cancel(String message) {
        if (session.isEmpty()) return;
        // Revoke native resources immediately, even if the renderer is busy.
        focused = selecting = false;
        stopMic();
        stopPlayback();
        panels.clear();
        event("cancel", message);
    }

    private void releaseInference() {
        inference.values().forEach(MoonshineWorker::close);
        inference.clear();
    }

    private void event(String name, Object value) { event(name, value, () -> {}); }

    private void event(String name, Object value, Runnable consumed) {
        if (web == null) { consumed.run(); return; }
        web.evaluateJavascript("window.androidEvent?.(" + JSONObject.quote(name) + ","
            + JSONObject.quote(array(value).toString()) + ")",
            ignored -> consumed.run());
    }

    private record PendingMic(String session, int request, boolean viaActivity) {}

    private void requestMic(int request, String id) {
        requireSession(id);
        if (!"preparing".equals(phase) || pendingMic != null || recording != null) {
            throw new IllegalStateException("A microphone request is already active.");
        }
        pendingMic = new PendingMic(id, request, false);
        if (app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startMicService();
        } else openMicPermission();
    }

    private void openMicPermission() {
        var pending = pendingMic;
        if (pending == null) return;
        pendingMic = new PendingMic(pending.session(), pending.request(), true);
        try {
            Intent intent = new Intent(app, MicrophonePermissionActivity.class).putExtra("session", pending.session());
            if (activity != null && activity.visible) activity.startActivity(intent);
            else if (keyboard != null && keyboardSession) keyboard.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            else throw new IllegalStateException();
        } catch (RuntimeException error) {
            microphoneFailed("Open the app or show the voice keyboard and grant microphone access before starting.");
        }
    }

    boolean micPermissionPending(String id) {
        return pendingMic != null && pendingMic.viaActivity() && pendingMic.session().equals(id);
    }

    void microphonePermission(String id, boolean allowed) {
        if (!micPermissionPending(id)) return;
        if (allowed) startMicService();
        else microphoneFailed("Microphone access was denied. Allow it in Android app settings and try again.");
    }

    private void startMicService() {
        PendingMic pending = pendingMic;
        if (pending == null) return;
        try {
            app.startForegroundService(new Intent(app, RecordingService.class).putExtra("session", pending.session()));
            main.postDelayed(() -> {
                if (pendingMic == pending) microphoneFailed("Android did not start the microphone service. Try again from the app.");
            }, 7000);
        } catch (RuntimeException error) {
            if (!pending.viaActivity()) openMicPermission();
            else microphoneFailed("Android denied microphone service startup. Check microphone permission and try again.");
        }
    }

    boolean wantsMic(String id) {
        return pendingMic != null && pendingMic.session().equals(id);
    }

    void foregroundRejected(String id) {
        if (!wantsMic(id)) return;
        if (!pendingMic.viaActivity()) openMicPermission();
        else microphoneFailed("Android denied foreground microphone access. Check Android app permissions.");
    }

    void microphoneReady(String id, RecordingService service) {
        if (!wantsMic(id)) { service.close(); return; }
        recording = service;
        var pending = pendingMic;
        pendingMic = null;
        reply(pending.request(), true, null);
    }

    void microphoneFailed(String message) {
        var pending = pendingMic;
        pendingMic = null;
        if (pending != null) reply(pending.request(), null, message);
    }

    void microphoneEnded(RecordingService service, String message) {
        if (recording != service) return;
        recording = null;
        cancel(message);
    }

    void audioFrame(RecordingService service, String id, String pcm, Runnable consumed) {
        if ((service != recording && service != playback) || !id.equals(session) || "canceling".equals(phase)) {
            consumed.run();
            return;
        }
        event(service == playback ? "playbackPcm" : "pcm", array(id, pcm), consumed);
    }

    private void stopMic() {
        if (pendingMic != null) microphoneFailed("Microphone start canceled.");
        RecordingService service = recording;
        recording = null;
        if (service != null) service.close();
    }

    private void requestPlayback(int request, String id) {
        requireSession(id);
        if (!"preparing".equals(phase) || keyboardSession || pendingPlayback != null || playback != null) {
            throw new IllegalStateException("Start Playback Audio from Live in the Android app.");
        }
        var owner = requireActivity();
        pendingPlayback = new PendingPlayback(id, request);
        try { owner.requestPlayback(id); }
        catch (RuntimeException error) { playbackFailed(id, "Could not open Android playback capture consent. Start again from Live."); }
    }

    boolean wantsPlayback(String id) {
        return pendingPlayback != null && pendingPlayback.session().equals(id);
    }

    void playbackPermission(String id, Intent consent) {
        if (!wantsPlayback(id)) return;
        if (consent == null) {
            playbackFailed(id, "Playback capture was denied or canceled. Start again and allow Android playback capture.");
            return;
        }
        try {
            app.startForegroundService(new Intent(app, PlaybackRecordingService.class)
                .putExtra("session", id).putExtra("consent", consent));
            main.postDelayed(() -> playbackFailed(id, "Android did not start the playback capture service. Try again from Live."), 7000);
        } catch (RuntimeException error) {
            playbackFailed(id, "Android denied foreground playback capture. Start again from Live.");
        }
    }

    void playbackFailed(String id, String message) {
        if (!wantsPlayback(id)) return;
        var pending = pendingPlayback;
        pendingPlayback = null;
        reply(pending.request(), null, message);
    }

    void playbackReady(String id, RecordingService service) {
        if (!wantsPlayback(id)) { service.close(); return; }
        playback = service;
        var pending = pendingPlayback;
        pendingPlayback = null;
        reply(pending.request(), true, null);
    }

    void playbackEnded(RecordingService service, String message) {
        if (playback != service) return;
        playback = null;
        cancel(message);
    }

    private void stopPlayback() {
        if (pendingPlayback != null) playbackFailed(pendingPlayback.session(), "Playback capture start canceled.");
        var service = playback;
        playback = null;
        if (service != null) service.close();
    }

    private void requireSession(String id) {
        if (id.isEmpty() || !id.equals(session) || "canceling".equals(phase)) {
            throw new IllegalStateException("The graph session has ended.");
        }
    }

    private void updateSession(JSONArray args) throws JSONException {
        String next = args.optString(0), nextPhase = args.getString(1);
        if ("idle".equals(nextPhase) || "canceling".equals(nextPhase)) {
            focused = selecting = false;
            stopMic();
            stopPlayback();
            panels.clear();
            releaseInference();
            assets.clear();
            releaseAudioFocus();
        }
        if ("stopping".equals(nextPhase)) panels.clear();
        if ("preparing".equals(nextPhase) && !next.equals(session)) {
            focused = args.optBoolean(3) && keyboardSession;
            selecting = args.optBoolean(4);
        }
        session = next;
        phase = nextPhase;
        status = args.optString(2);
        if ("idle".equals(phase)) keyboardSession = false;
        refreshKeyboard();
    }

    private void acquireAudioFocus() {
        if (focus != null) return;
        var request = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener(change -> {
                if (change < 0) cancel("Android audio focus was lost. Start again when playback is available.");
            }, main).build();
        if (audio.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            throw new IllegalStateException("Android denied audio focus. Start playback from the visible app.");
        }
        focus = request;
    }

    private void releaseAudioFocus() {
        if (focus == null) return;
        audio.abandonAudioFocusRequest(focus);
        focus = null;
    }

    private MainActivity requireActivity() {
        if (activity == null || !activity.visible) throw new IllegalStateException("Open the app for this action.");
        return activity;
    }

    private final class Bridge {
        @JavascriptInterface public void request(String payload) {
            main.post(() -> { if (isMainPage(web)) handle(payload); });
        }
    }

    private void handle(String payload) {
        int request = -1;
        try {
            JSONArray call = new JSONArray(payload);
            request = call.getInt(0);
            String action = call.getString(1);
            JSONArray args = call.getJSONArray(2);
            Object result = null;
            switch (action) {
                case "ready" -> {
                    ready = true;
                    if ("Opening voice typing… Press Start when ready.".equals(status)) status = "";
                    refreshKeyboard();
                }
                case "session" -> updateSession(args);
                case "keyboardError" -> { status = args.getString(0); keyboardSession = false; refreshKeyboard(); }
                case "micStart" -> { requestMic(request, args.getString(0)); return; }
                case "micStop" -> { if (args.getString(0).equals(session)) stopMic(); }
                case "playbackStart" -> { requestPlayback(request, args.getString(0)); return; }
                case "playbackStop" -> { if (args.getString(0).equals(session)) stopPlayback(); }
                case "insert" -> {
                    requireSession(args.getString(0));
                    if (!focused) throw new IllegalStateException("The voice keyboard session is no longer authorized.");
                    result = keyboard == null ? "unavailable" : keyboard.commit(args.getString(1));
                }
                case "selection" -> {
                    requireSession(args.getString(0));
                    result = keyboardSession && selecting && keyboard != null ? keyboard.selectedText() : null;
                }
                case "floating" -> {
                    requireSession(args.getString(0));
                    if (!"stopping".equals(phase)) panels.update(args.getString(1), args.getString(2));
                }
                case "allowDownloads" -> assets.allow(args.getJSONArray(0));
                case "clearDownloads" -> assets.clear();
                case "moonshineModel" -> {
                    String operation = args.getString(0), key = args.getString(1), ticket = args.getString(2);
                    if (operation.equals("remove") && !session.isEmpty()) throw new IllegalStateException("Stop the graph before deleting models.");
                    int callback = request;
                    WebView owner = web;
                    models.process(operation, key, ticket,
                        progress -> main.post(() -> { if (web == owner) event("modelProgress", array(ticket, progress)); }),
                        view -> main.post(() -> { if (web == owner) reply(callback, view, null); }));
                    return;
                }
                case "cancelMoonshineModel" -> models.cancel(args.getString(0));
                case "moonshine" -> postMoonshine(args);
                case "closeMoonshine" -> {
                    MoonshineWorker worker = inference.remove(args.getString(0));
                    if (worker != null) worker.close();
                }
                case "audioFocus" -> { requireSession(args.getString(0)); acquireAudioFocus(); }
                case "keyboardSettings" -> requireActivity().startActivity(new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS));
                case "keyboardPicker" -> requireActivity().getSystemService(android.view.inputmethod.InputMethodManager.class)
                    .showInputMethodPicker();
                case "overlaySettings" -> requireActivity().startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + app.getPackageName())));
                case "notificationPermission" -> requireActivity().requestPermissions(
                    new String[] { Manifest.permission.POST_NOTIFICATIONS }, 3);
                case "export" -> { requireActivity().export(request, args.getString(0), args.getString(1), args.getString(2)); return; }
                default -> throw new IllegalArgumentException("Unknown Android host action.");
            }
            reply(request, result, null);
        } catch (JSONException | RuntimeException error) {
            reply(request, null, Objects.toString(error.getMessage(), "Android host action failed."));
        }
    }

    private void postMoonshine(JSONArray args) throws JSONException {
        requireSession(args.getString(0));
        String workerId = args.getString(1), model = args.getString(2);
        JSONObject message = args.getJSONObject(3);
        MoonshineWorker worker = inference.get(workerId);
        if (worker == null) {
            if (!"load".equals(message.getString("type"))) throw new IllegalStateException("Unknown Moonshine session.");
            worker = new MoonshineWorker(models.directory(model), model.equals(MoonshineModels.JAPANESE),
                value -> main.post(() -> {
                    if (inference.containsKey(workerId)) event("moonshine", array(workerId, value));
                }));
            inference.put(workerId, worker);
        }
        worker.post(message);
    }

    void reply(int request, Object result, String error) {
        event("reply", array(request, result, error));
    }

    private static JSONArray array(Object... values) {
        JSONArray result = new JSONArray();
        for (Object value : values) result.put(value == null ? JSONObject.NULL : value);
        return result;
    }
}
