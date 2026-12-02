package com.takahirox.myaudiototext;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;
import android.util.Base64;
import java.util.concurrent.Semaphore;

public class RecordingService extends Service {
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
    private final boolean playback;
    private MediaProjection projection;
    private final MediaProjection.Callback projectionCallback = new MediaProjection.Callback() {
        @Override public void onStop() {
            if (!closing) end("Android ended or revoked playback capture. Start again to request access.");
        }
    };

    public RecordingService() { this(false); }
    RecordingService(boolean playback) { this.playback = playback; }

    private String source() { return playback ? "playback audio" : "the microphone"; }

    private void end(String message) {
        if (playback) host.playbackEnded(this, message);
        else host.microphoneEnded(this, message);
        close();
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        host = GraphHost.get(this);
        if (intent == null) { close(); return START_NOT_STICKY; }
        String requested = intent.getStringExtra("session");
        if (STOP.equals(intent.getAction())) {
            if (session == null) stopSelf(startId);
            else if (session.equals(requested)) end("Recording canceled from the notification.");
            return START_NOT_STICKY;
        }
        if (session != null) return START_NOT_STICKY;
        // A start can race Cancel. Promote first to satisfy Android's deadline,
        // then immediately release an obsolete request without opening audio.
        try {
            startForeground(playback ? 2 : 1, notification(requested), playback
                ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION : ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } catch (RuntimeException error) {
            if (playback) host.playbackFailed(requested, "Android denied foreground playback capture. Start again from Live.");
            else host.foregroundRejected(requested);
            close();
            return START_NOT_STICKY;
        }
        if (!(playback ? host.wantsPlayback(requested) : host.wantsMic(requested))) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        session = requested;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            if (playback) host.playbackFailed(requested, "Android revoked the audio permission required for playback capture.");
            else host.microphoneFailed("Android microphone access was revoked. Grant it in app settings and retry.");
            close();
            return START_NOT_STICKY;
        }
        try {
            int minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT);
            if (minimum <= 0) throw new IllegalStateException("Unsupported 16 kHz audio format.");
            var builder = new AudioRecord.Builder().setAudioFormat(new AudioFormat.Builder().setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(Math.max(minimum, FRAME_BYTES * 4));
            if (playback) {
                Intent consent = intent.getParcelableExtra("consent", Intent.class);
                projection = getSystemService(MediaProjectionManager.class).getMediaProjection(Activity.RESULT_OK, consent);
                if (projection == null) throw new IllegalStateException("No playback capture consent.");
                projection.registerCallback(projectionCallback, main);
                builder.setAudioPlaybackCaptureConfig(new AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN).build());
            } else {
                builder.setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION);
            }
            recorder = builder.build();
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED || recorder.getSampleRate() != SAMPLE_RATE
                    || recorder.getChannelCount() != 1 || recorder.getAudioFormat() != AudioFormat.ENCODING_PCM_16BIT) {
                throw new IllegalStateException("Could not initialize 16 kHz mono PCM.");
            }
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IllegalStateException("Android did not start audio capture.");
            }
            reading = true;
            AudioRecord input = recorder;
            new Thread(() -> read(input, requested), "Graph " + source()).start();
            if (playback) host.playbackReady(requested, this);
            else host.microphoneReady(requested, this);
        } catch (RuntimeException error) {
            if (playback) host.playbackFailed(requested, "Playback Audio unavailable. Start again and allow Android playback capture.");
            else host.microphoneFailed("Microphone unavailable. Check Android microphone access and other recording apps, then retry.");
            close();
        }
        return START_NOT_STICKY;
    }

    private Notification notification(String id) {
        var manager = getSystemService(NotificationManager.class);
        String channel = playback ? "graph_playback" : "graph_microphone";
        manager.createNotificationChannel(new NotificationChannel(channel, playback ? "Graph playback audio" : "Graph microphone",
            NotificationManager.IMPORTANCE_LOW));
        var cancel = PendingIntent.getService(this, 0,
            new Intent(this, getClass()).setAction(STOP).putExtra("session", id),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        var open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, channel).setSmallIcon(playback ? android.R.drawable.ic_media_play : android.R.drawable.ic_btn_speak_now)
            .setContentTitle("My Audio to Text is capturing " + source())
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
                if (count <= 0) throw new IllegalStateException("Android stopped capturing " + source() + ".");
                if (!inFlight.tryAcquire()) throw new IllegalStateException("The graph fell behind while capturing " + source() + ".");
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
                if (failure != null && !closing) end(failure);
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
        if (projection != null) {
            projection.unregisterCallback(projectionCallback);
            projection.stop();
            projection = null;
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() {
        if (host != null && !closing) end("Android stopped capturing " + source() + ".");
        else close();
        super.onDestroy();
    }
}
