package com.takahirox.myaudiototext;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.widget.TextView;

public final class MicrophonePermissionActivity extends Activity {
    private GraphHost host;
    private String session;
    private boolean requested, answered;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        host = GraphHost.get(this);
        session = getIntent().getStringExtra("session");
        requested = state != null && state.getBoolean("requested");
        TextView explanation = new TextView(this);
        explanation.setGravity(android.view.Gravity.CENTER);
        explanation.setText("Starting the graph microphone…");
        setContentView(explanation);
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        out.putBoolean("requested", requested);
        super.onSaveInstanceState(out);
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused) return;
        if (!host.micPermissionPending(session)) { finish(); return; }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            complete(true);
        } else if (!requested) {
            requested = true;
            requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, 1);
        }
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == 1 && (results.length == 0 || results[0] != PackageManager.PERMISSION_GRANTED)) {
            complete(false);
        } else if (requestCode == 1 && hasWindowFocus()) {
            complete(true);
        }
    }

    private void complete(boolean permitted) {
        answered = true;
        host.microphonePermission(session, permitted);
        finish();
    }

    @Override protected void onDestroy() {
        if (isFinishing() && !answered) host.microphonePermission(session, false);
        super.onDestroy();
    }
}
