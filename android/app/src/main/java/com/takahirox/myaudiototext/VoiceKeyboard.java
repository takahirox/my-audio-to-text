package com.takahirox.myaudiototext;

import android.content.Intent;
import android.inputmethodservice.InputMethodService;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

public final class VoiceKeyboard extends InputMethodService {
    private GraphHost host;
    private boolean editing;
    private Button start, stop, cancel;
    private TextView message;

    @Override public void onCreate() {
        super.onCreate();
        host = GraphHost.get(this);
        host.attachKeyboard(this);
    }

    @Override public View onCreateInputView() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(8 * getResources().getDisplayMetrics().density);
        int navigationSpace = Math.round(32 * getResources().getDisplayMetrics().density);
        panel.setPadding(padding, padding, padding, padding + navigationSpace);
        panel.setOnApplyWindowInsetsListener((view, insets) -> {
            int bottom = insets.getInsets(WindowInsets.Type.navigationBars()).bottom;
            panel.setPadding(padding, padding, padding, padding + Math.max(navigationSpace, bottom));
            return insets;
        });
        message = new TextView(this);
        message.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        panel.addView(message);
        var controls = new LinearLayout(this);
        start = button(controls, "Start", () -> host.keyboardAction("start"));
        stop = button(controls, "Stop", () -> host.keyboardAction("stop"));
        cancel = button(controls, "Cancel", () -> host.keyboardAction("cancel"));
        button(controls, "Switch keyboard", this::switchKeyboard);
        button(controls, "Settings", () -> startActivity(new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)));
        panel.addView(controls);
        host.keyboardVisible();
        host.attachKeyboard(this);
        return panel;
    }

    private Button button(LinearLayout row, String label, Runnable action) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setOnClickListener(view -> action.run());
        row.addView(button);
        return button;
    }

    private void switchKeyboard() {
        host.cancel("");
        if (!switchToPreviousInputMethod()) getSystemService(InputMethodManager.class).showInputMethodPicker();
    }

    void update(String phase, String status) {
        if (message == null) return;
        start.setVisibility("idle".equals(phase) ? View.VISIBLE : View.GONE);
        stop.setVisibility("running".equals(phase) ? View.VISIBLE : View.GONE);
        cancel.setVisibility("idle".equals(phase) || "canceling".equals(phase) ? View.GONE : View.VISIBLE);
        message.setText(status.isEmpty() ? switch (phase) {
            case "preparing" -> "Preparing graph…";
            case "running" -> "Voice graph running";
            case "stopping" -> "Finishing…";
            case "canceling" -> "Canceling…";
            default -> "My Audio to Text";
        } : status);
    }

    @Override public boolean onEvaluateFullscreenMode() { return false; }

    @Override public void onStartInput(EditorInfo info, boolean restarting) {
        super.onStartInput(info, restarting);
        editing = info != null;
        host.selectionChanged(this);
    }

    @Override public void onFinishInput() {
        editing = false;
        host.selectionChanged(this);
        super.onFinishInput();
    }

    @Override public void onUpdateSelection(int oldStart, int oldEnd, int start, int end, int candidatesStart, int candidatesEnd) {
        super.onUpdateSelection(oldStart, oldEnd, start, end, candidatesStart, candidatesEnd);
        host.selectionChanged(this);
    }

    @Override public void onUnbindInput() {
        editing = false;
        host.selectionChanged(this);
        super.onUnbindInput();
    }

    private InputConnection editor() { return editing ? getCurrentInputConnection() : null; }

    String selectedText() {
        InputConnection connection = editor();
        if (connection == null) return "";
        try {
            CharSequence selected = connection.getSelectedText(0);
            return selected == null ? "" : selected.toString();
        } catch (RuntimeException unavailable) { return ""; }
    }

    boolean commit(String text) {
        InputConnection connection = editor();
        if (connection == null || text.isEmpty()) return false;
        try { return connection.commitText(text, 1); }
        catch (RuntimeException unavailable) { return false; }
    }

    @Override public void onDestroy() {
        host.detachKeyboard(this);
        super.onDestroy();
    }
}
