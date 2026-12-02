package fixture.playback;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioTrack;
import android.media.AudioFormat;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;
import android.os.IBinder;

// A separate eligible app with a known stereo signal at a different sample rate.
public final class PlaybackFixture extends Activity {
    private AudioTrack track;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state == null && getIntent().getBooleanExtra("replaceProjection", false)) {
            var manager = getSystemService(MediaProjectionManager.class);
            startActivityForResult(manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay()), 1);
        }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == 1 && result == RESULT_OK) {
            startForegroundService(new Intent(this, ReplacementProjection.class).putExtra("consent", data));
        }
    }

    @Override protected void onStart() {
        super.onStart();
        if (getIntent().getBooleanExtra("replaceProjection", false)) return;
        short[] stereo = new short[48000 * 2];
        for (int i = 0; i < 48000; i++) {
            stereo[2 * i] = (short)(10000 * Math.sin(2 * Math.PI * 440 * i / 48000));
            stereo[2 * i + 1] = (short)(10000 * Math.sin(2 * Math.PI * 880 * i / 48000));
        }
        track = new AudioTrack.Builder()
            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_ALL).build())
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(48000)
                .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(stereo.length * 2).build();
        track.write(stereo, 0, stereo.length);
        track.setLoopPoints(0, 48000, -1);
        track.play();
    }

    @Override protected void onStop() {
        if (track != null) { track.release(); track = null; }
        super.onStop();
    }

    public static final class ReplacementProjection extends Service {
        @Override public IBinder onBind(Intent intent) { return null; }

        @Override public int onStartCommand(Intent intent, int flags, int startId) {
            String channel = "projection-fixture";
            getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(channel, "Projection fixture", NotificationManager.IMPORTANCE_LOW));
            startForeground(1, new Notification.Builder(this, channel)
                .setSmallIcon(android.R.drawable.ic_media_play).setContentTitle("Projection fixture").build(),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            var consent = intent.getParcelableExtra("consent", Intent.class);
            var projection = getSystemService(MediaProjectionManager.class).getMediaProjection(Activity.RESULT_OK, consent);
            // Starting this token makes Android revoke the capture owned by the graph.
            projection.stop();
            stopSelf();
            return START_NOT_STICKY;
        }
    }
}
