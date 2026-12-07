package com.takahirox.myaudiototext;

import static org.junit.Assert.assertEquals;

import android.view.inputmethod.InputConnection;
import java.lang.reflect.Proxy;
import java.util.function.BooleanSupplier;
import org.junit.Test;

public class VoiceKeyboardTest {
    @Test public void invalidConnectionLeavesTextAvailableForReconnection() {
        assertEquals("unavailable", VoiceKeyboard.commit(connection(() -> false), "voice"));
        assertEquals("dispatched", VoiceKeyboard.commit(connection(() -> true), "voice"));
    }

    @Test public void connectionExceptionLeavesDispatchUncertain() {
        InputConnection connection = connection(() -> { throw new IllegalStateException("Connection failed during dispatch"); });
        assertEquals("ambiguous", VoiceKeyboard.commit(connection, "voice"));
    }

    private static InputConnection connection(BooleanSupplier result) {
        return (InputConnection) Proxy.newProxyInstance(InputConnection.class.getClassLoader(),
            new Class<?>[]{InputConnection.class}, (proxy, method, args) -> {
                assertEquals("commitText", method.getName());
                assertEquals("voice", args[0]);
                assertEquals(1, args[1]);
                return result.getAsBoolean();
            });
    }
}
