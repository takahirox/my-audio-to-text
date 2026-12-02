#include <pulse/pulseaudio.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

struct capture {
    pa_mainloop *loop;
    pa_context *context;
    pa_stream *stream;
    char *monitor;
};

static void fail(struct capture *capture, const char *message) {
    fprintf(stderr, "%s\n", message);
    pa_mainloop_quit(capture->loop, EXIT_FAILURE);
}

static bool is_monitor(struct capture *capture) {
    const char *device = pa_stream_get_device_name(capture->stream);
    return device && strcmp(device, capture->monitor) == 0;
}

static void stream_state(pa_stream *stream, void *data) {
    struct capture *capture = data;
    switch (pa_stream_get_state(stream)) {
        case PA_STREAM_READY: {
            const pa_sample_spec *format = pa_stream_get_sample_spec(stream);
            if (!format || format->format != PA_SAMPLE_FLOAT32LE || format->rate != 16000 || format->channels != 1) {
                fail(capture, "The playback monitor did not provide 16 kHz mono PCM.");
                return;
            }
            if (!is_monitor(capture)) {
                fail(capture, "Audio server did not open the requested output monitor.");
                return;
            }
            fputs("READY\n", stderr);
            fflush(stderr);
            break;
        }
        case PA_STREAM_FAILED:
        case PA_STREAM_TERMINATED:
            fail(capture, "The audio server disconnected the output monitor. Check the default output and start again.");
            break;
        default:
            break;
    }
}

static void stream_moved(pa_stream *stream, void *data) {
    (void)stream;
    struct capture *capture = data;
    if (!is_monitor(capture)) fail(capture, "The playback output changed. Start again to capture the new default output.");
}

static void audio_ready(pa_stream *stream, size_t available, void *data) {
    struct capture *capture = data;
    if (!is_monitor(capture)) return;
    while (available) {
        const void *pcm;
        size_t size;
        if (pa_stream_peek(stream, &pcm, &size) < 0) {
            fail(capture, "Could not read the playback output monitor.");
            return;
        }
        if (!size) return;
        bool written = true;
        if (pcm) {
            written = fwrite(pcm, 1, size, stdout) == size;
        } else {
            static const unsigned char silence[4096] = {0};
            for (size_t remaining = size; remaining && written;) {
                size_t count = remaining < sizeof(silence) ? remaining : sizeof(silence);
                written = fwrite(silence, 1, count, stdout) == count;
                remaining -= count;
            }
        }
        pa_stream_drop(stream);
        if (!written) {
            pa_mainloop_quit(capture->loop, EXIT_SUCCESS);
            return;
        }
        available = size >= available ? 0 : available - size;
    }
}

static void sink_info(pa_context *context, const pa_sink_info *sink, int end, void *data) {
    struct capture *capture = data;
    if (!sink) {
        if (!capture->stream || end < 0) fail(capture, "The default playback output has no available monitor.");
        return;
    }
    if (!sink->monitor_source_name || !(capture->monitor = strdup(sink->monitor_source_name))) {
        fail(capture, "The default playback output has no available monitor.");
        return;
    }
    const pa_sample_spec format = { .format = PA_SAMPLE_FLOAT32LE, .rate = 16000, .channels = 1 };
    const pa_buffer_attr buffer = { .maxlength = 32000, .fragsize = 3200 };
    capture->stream = pa_stream_new(context, "Playback Audio", &format, NULL);
    if (!capture->stream) {
        fail(capture, "Could not create the playback monitor stream.");
        return;
    }
    pa_stream_set_state_callback(capture->stream, stream_state, capture);
    pa_stream_set_read_callback(capture->stream, audio_ready, capture);
    pa_stream_set_moved_callback(capture->stream, stream_moved, capture);
    if (pa_stream_connect_record(capture->stream, capture->monitor, &buffer,
        PA_STREAM_DONT_MOVE | PA_STREAM_ADJUST_LATENCY) < 0) {
        fail(capture, "Could not open the default playback monitor at 16 kHz mono.");
    }
}

static void server_info(pa_context *context, const pa_server_info *server, void *data) {
    struct capture *capture = data;
    pa_operation *request = server && server->default_sink_name
        ? pa_context_get_sink_info_by_name(context, server->default_sink_name, sink_info, capture) : NULL;
    if (request) pa_operation_unref(request);
    else fail(capture, "No default playback output is available on the audio server.");
}

static void context_state(pa_context *context, void *data) {
    struct capture *capture = data;
    switch (pa_context_get_state(context)) {
        case PA_CONTEXT_READY: {
            pa_operation *request = pa_context_get_server_info(context, server_info, capture);
            if (request) pa_operation_unref(request);
            else fail(capture, "Cannot query the default playback output.");
            break;
        }
        case PA_CONTEXT_FAILED:
        case PA_CONTEXT_TERMINATED:
            fail(capture, "Cannot connect to PulseAudio or the PipeWire PulseAudio service in this session.");
            break;
        default:
            break;
    }
}

static void stop(pa_mainloop_api *api, pa_io_event *event, int fd, pa_io_event_flags_t flags, void *data) {
    (void)event;
    (void)fd;
    (void)flags;
    (void)data;
    api->quit(api, EXIT_SUCCESS);
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    setvbuf(stdout, NULL, _IONBF, 0);
    struct capture capture = { .loop = pa_mainloop_new() };
    if (!capture.loop) return EXIT_FAILURE;
    pa_mainloop_api *api = pa_mainloop_get_api(capture.loop);
    capture.context = pa_context_new(api, "My Audio to Text");
    if (!capture.context) {
        pa_mainloop_free(capture.loop);
        return EXIT_FAILURE;
    }
    pa_io_event *eof = api->io_new(api, STDIN_FILENO, PA_IO_EVENT_INPUT | PA_IO_EVENT_HANGUP, stop, NULL);
    pa_context_set_state_callback(capture.context, context_state, &capture);
    int result = EXIT_FAILURE;
    if (pa_context_connect(capture.context, NULL, PA_CONTEXT_NOAUTOSPAWN, NULL) < 0)
        fputs("Cannot connect to PulseAudio or the PipeWire PulseAudio service in this session.\n", stderr);
    else
        pa_mainloop_run(capture.loop, &result);

    if (capture.stream) pa_stream_unref(capture.stream);
    pa_context_set_state_callback(capture.context, NULL, NULL);
    pa_context_disconnect(capture.context);
    pa_context_unref(capture.context);
    api->io_free(eof);
    pa_mainloop_free(capture.loop);
    free(capture.monitor);
    return result;
}
