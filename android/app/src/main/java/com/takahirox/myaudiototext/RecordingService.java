package com.takahirox.myaudiototext;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;
import android.util.Base64;
import java.util.concurrent.Semaphore;

public final class RecordingService extends Service {
    private static final String CHANNEL = "graph_microphone";
    private static final String STOP = "stop";
    private static final int SAMPLE_RATE = 16_000;
    private static final int FRAME_BYTES = 3_200;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Semaphore inFlight = new Semaphore(12);
    private GraphHost host;
    private volatile boolean reading;
    private boolean closing;
    private String session;
    private AudioRecord recorder;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        host = GraphHost.get(this);
        if (intent == null || STOP.equals(intent.getAction())) {
            if (session != null) host.microphoneEnded(this, "Recording canceled from the notification.");
            close();
            return START_NOT_STICKY;
        }
        String requested = intent.getStringExtra("session");
        if (session != null) return START_NOT_STICKY;
        // A start can race Cancel. Promote first to satisfy Android's deadline,
        // then immediately release an obsolete request without opening audio.
        try {
            startForeground(1, notification(requested), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } catch (RuntimeException error) {
            host.foregroundRejected(requested);
            close();
            return START_NOT_STICKY;
        }
        if (!host.wantsMic(requested)) { close(); return START_NOT_STICKY; }
        session = requested;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            host.microphoneFailed("Android microphone access was revoked. Grant it in app settings and retry.");
            close();
            return START_NOT_STICKY;
        }
        try {
            int minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT);
            if (minimum <= 0) throw new IllegalStateException("Unsupported 16 kHz microphone format.");
            recorder = new AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                .setAudioFormat(new AudioFormat.Builder().setSampleRate(SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(Math.max(minimum, FRAME_BYTES * 4)).build();
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED || recorder.getSampleRate() != SAMPLE_RATE) {
                throw new IllegalStateException("Could not initialize 16 kHz mono microphone audio.");
            }
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IllegalStateException("Android did not start audio capture.");
            }
            reading = true;
            AudioRecord input = recorder;
            new Thread(() -> read(input, requested), "Graph microphone").start();
            host.microphoneReady(requested, this);
        } catch (RuntimeException error) {
            host.microphoneFailed("Microphone unavailable. Check Android microphone access and other recording apps, then retry.");
            close();
        }
        return START_NOT_STICKY;
    }

    private Notification notification(String id) {
        var manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Graph microphone",
            NotificationManager.IMPORTANCE_LOW));
        var cancel = PendingIntent.getService(this, 0,
            new Intent(this, RecordingService.class).setAction(STOP).putExtra("session", id),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        var open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("My Audio to Text is using the microphone")
            .setContentText("Audio is processed on this device.")
            .setOngoing(true).setContentIntent(open)
            .addAction(new Notification.Action.Builder(null, "Cancel recording", cancel).build()).build();
    }

    private void read(AudioRecord input, String id) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
        short[] samples = new short[FRAME_BYTES / 2];
        byte[] pcm = new byte[FRAME_BYTES];
        String reason = null;
        try {
            while (reading) {
                int count = input.read(samples, 0, samples.length, AudioRecord.READ_BLOCKING);
                if (!reading) break;
                if (count <= 0) throw new IllegalStateException("Microphone disconnected or stopped by Android.");
                if (!inFlight.tryAcquire()) throw new IllegalStateException("The graph fell behind microphone capture.");
                for (int i = 0; i < count; i++) {
                    pcm[i * 2] = (byte) samples[i];
                    pcm[i * 2 + 1] = (byte) (samples[i] >> 8);
                }
                String frame = Base64.encodeToString(pcm, 0, count * 2, Base64.NO_WRAP);
                main.post(() -> host.audioFrame(this, id, frame, inFlight::release));
            }
        } catch (RuntimeException error) {
            if (reading) reason = error.getMessage();
        } finally {
            String failure = reason;
            main.post(() -> {
                input.release();
                if (recorder == input) recorder = null;
                if (failure != null && !closing) {
                    host.microphoneEnded(this, failure);
                    close();
                }
            });
        }
    }

    void close() {
        if (closing) return;
        closing = true;
        boolean wasReading = reading;
        reading = false;
        if (recorder != null) {
            try { recorder.stop(); } catch (IllegalStateException ignored) { }
            if (!wasReading) { recorder.release(); recorder = null; }
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() {
        close();
        if (host != null) host.microphoneEnded(this, "Android ended microphone recording.");
        super.onDestroy();
    }
}
