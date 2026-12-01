package com.takahirox.myaudiototext;

import android.content.Context;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.provider.Settings;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.TextView;
import java.util.LinkedHashMap;
import java.util.Map;

final class FloatingPanels {
    private final Context app;
    private final WindowManager windows;
    private final Map<String, Panel> panels = new LinkedHashMap<>();
    private FrameLayout root;

    FloatingPanels(Context app) {
        this.app = app;
        windows = app.getSystemService(WindowManager.class);
    }

    void present(FrameLayout root) {
        this.root = root;
        panels.values().forEach(Panel::render);
    }

    void update(String id, String text) {
        if (text.isEmpty() && !panels.containsKey(id)) return;
        Panel panel = panels.computeIfAbsent(id, key -> new Panel(panels.size()));
        panel.text = text;
        panel.render();
    }

    void clear() {
        panels.values().forEach(Panel::remove);
        panels.clear();
    }

    private int dp(int pixels) { return Math.round(pixels * app.getResources().getDisplayMetrics().density); }

    private final class Panel {
        private final TextView view;
        private String text = "";
        private int x, y;
        private float touchX, touchY;
        private int startX, startY;
        private FrameLayout parent;
        private WindowManager.LayoutParams overlay;

        Panel(int index) {
            x = dp(12 + 12 * (index % 6));
            y = dp(96 + 60 * (index % 6));
            view = new TextView(app);
            view.setTextColor(Color.WHITE);
            view.setTextSize(15);
            view.setMaxLines(4);
            view.setEllipsize(android.text.TextUtils.TruncateAt.END);
            view.setPadding(dp(12), dp(8), dp(12), dp(8));
            var background = new GradientDrawable();
            background.setColor(0xEF1A2433);
            background.setCornerRadius(dp(10));
            view.setBackground(background);
            view.setOnTouchListener((target, event) -> {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN -> {
                        startX = x; startY = y;
                        touchX = event.getRawX(); touchY = event.getRawY();
                        return true;
                    }
                    case MotionEvent.ACTION_MOVE -> {
                        x = startX + Math.round(event.getRawX() - touchX);
                        y = startY + Math.round(event.getRawY() - touchY);
                        position();
                        return true;
                    }
                    case MotionEvent.ACTION_UP -> { return true; }
                    default -> { return false; }
                }
            });
        }

        void render() {
            boolean wantsOverlay = !text.isEmpty() && root == null && Settings.canDrawOverlays(app);
            if (text.isEmpty() || parent != root || (overlay != null && !wantsOverlay)) remove();
            if (text.isEmpty()) return;
            view.setText(text);
            if (root != null && parent == null) {
                root.addView(view, new FrameLayout.LayoutParams(width(), ViewGroup.LayoutParams.WRAP_CONTENT,
                    Gravity.TOP | Gravity.LEFT));
                parent = root;
            } else if (wantsOverlay && overlay == null) {
                var params = new WindowManager.LayoutParams(width(), ViewGroup.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                    PixelFormat.TRANSLUCENT);
                params.setTitle("My Audio to Text floating display");
                params.gravity = Gravity.TOP | Gravity.LEFT;
                params.x = x; params.y = y;
                try { windows.addView(view, params); overlay = params; }
                catch (RuntimeException unavailable) { return; }
            }
            position();
        }

        private int width() {
            int available = root != null && root.getWidth() > 0 ? root.getWidth()
                : windows.getCurrentWindowMetrics().getBounds().width();
            return Math.min(dp(260), Math.max(dp(120), available - dp(24)));
        }

        private void position() {
            if (parent == null && overlay == null) return;
            var bounds = windows.getCurrentWindowMetrics().getBounds();
            int width = parent != null && parent.getWidth() > 0 ? parent.getWidth() : bounds.width();
            int height = parent != null && parent.getHeight() > 0 ? parent.getHeight() : bounds.height();
            x = Math.max(0, Math.min(x, width - width()));
            y = Math.max(0, Math.min(y, height - Math.max(dp(110), view.getHeight())));
            if (parent != null) {
                var params = (FrameLayout.LayoutParams) view.getLayoutParams();
                params.leftMargin = x; params.topMargin = y; params.width = width();
                view.setLayoutParams(params);
            } else if (overlay != null) {
                overlay.x = x; overlay.y = y; overlay.width = width();
                try { windows.updateViewLayout(view, overlay); }
                catch (RuntimeException unavailable) { remove(); }
            }
        }

        void remove() {
            if (parent != null) { parent.removeView(view); parent = null; }
            if (overlay != null) {
                try { windows.removeViewImmediate(view); }
                catch (RuntimeException unavailable) { }
                overlay = null;
            }
        }
    }
}
