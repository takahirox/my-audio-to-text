package com.takahirox.myaudiototext;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.view.WindowInsets;
import android.webkit.ValueCallback;
import android.widget.FrameLayout;
import android.widget.Toast;
import java.io.IOException;
import java.util.Objects;

public final class MainActivity extends Activity {
    private static final int IMPORT = 1, EXPORT = 2, PROJECTION = 4, PLAYBACK_AUDIO_PERMISSION = 5;
    private static final int MAX_EXPORT_BYTES = 32 * 1024 * 1024;
    private GraphHost host;
    private ValueCallback<Uri[]> importResult;
    private Export export;
    private String playbackSession;
    FrameLayout root;
    boolean visible;

    private record Export(int request, String base64) {}

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null) playbackSession = state.getString("playbackSession");
        root = new FrameLayout(this);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            var sides = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                | WindowInsets.Type.ime());
            view.setPadding(sides.left, sides.top, sides.right, sides.bottom);
            return WindowInsets.CONSUMED;
        });
        getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        setContentView(root);
        host = GraphHost.get(this);
        host.attach(this, root);
    }

    @Override protected void onResume() {
        super.onResume();
        visible = true;
        host.activityVisibilityChanged();
    }

    @Override protected void onStop() {
        visible = false;
        host.activityVisibilityChanged();
        super.onStop();
    }

    @Override protected void onDestroy() {
        if (importResult != null) importResult.onReceiveValue(null);
        if (export != null) host.reply(export.request(), null, "Export interrupted. Try again.");
        host.detach(this);
        super.onDestroy();
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        state.putString("playbackSession", playbackSession);
        super.onSaveInstanceState(state);
    }

    void requestPlayback(String id) {
        if (playbackSession != null) throw new IllegalStateException("A playback capture prompt is already open.");
        playbackSession = id;
        try {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, PLAYBACK_AUDIO_PERMISSION);
            } else openPlaybackConsent();
        } catch (RuntimeException error) {
            playbackSession = null;
            throw error;
        }
    }

    private void openPlaybackConsent() {
        var projection = getSystemService(MediaProjectionManager.class);
        Intent consent = Build.VERSION.SDK_INT >= 34
            ? projection.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
            : projection.createScreenCaptureIntent();
        startActivityForResult(consent, PROJECTION);
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request != PLAYBACK_AUDIO_PERMISSION || playbackSession == null) return;
        if (host.wantsPlayback(playbackSession) && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            try { openPlaybackConsent(); return; }
            catch (RuntimeException error) { /* Report and clear this request below. */ }
        }
        String id = playbackSession;
        playbackSession = null;
        host.playbackFailed(id, "Playback capture needs Android audio permission and capture consent. Allow access and try again.");
    }

    void importGraph(ValueCallback<Uri[]> result) {
        if (importResult != null) importResult.onReceiveValue(null);
        importResult = result;
        try {
            startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*"), IMPORT);
        } catch (RuntimeException error) {
            importResult = null;
            result.onReceiveValue(null);
            Toast.makeText(this, "No Android document picker is available.", Toast.LENGTH_LONG).show();
        }
    }

    void export(int request, String name, String mime, String base64) {
        if (export != null) throw new IllegalStateException("An export is already open.");
        if (!mime.equals("application/json") && !mime.equals("audio/wav")) throw new IllegalArgumentException("Unsupported export type.");
        if (base64.length() > (MAX_EXPORT_BYTES + 2) / 3 * 4) throw new IllegalArgumentException("Export exceeds 32 MiB.");
        Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime).putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(picker, EXPORT);
        export = new Export(request, base64);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == PROJECTION && playbackSession != null) {
            String id = playbackSession;
            playbackSession = null;
            host.playbackPermission(id, resultCode == RESULT_OK ? data : null);
            return;
        }
        Uri uri = resultCode == RESULT_OK && data != null ? data.getData() : null;
        if (requestCode == IMPORT && importResult != null) {
            var result = importResult;
            importResult = null;
            result.onReceiveValue(uri == null ? null : new Uri[] { uri });
        } else if (requestCode == EXPORT && export != null) {
            var operation = export;
            export = null;
            if (uri == null) { host.reply(operation.request(), false, null); return; }
            new Thread(() -> {
                String failure = null;
                try (var output = getContentResolver().openOutputStream(uri, "wt")) {
                    if (output == null) throw new IOException("The document provider did not open the file.");
                    output.write(Base64.decode(operation.base64(), Base64.NO_WRAP));
                } catch (IOException | RuntimeException error) {
                    failure = Objects.toString(error.getMessage(), "Could not save document.");
                }
                String message = failure;
                runOnUiThread(() -> host.reply(operation.request(), message == null, message));
            }, "Save graph document").start();
        }
    }
}
