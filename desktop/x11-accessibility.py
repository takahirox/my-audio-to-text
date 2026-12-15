"""Read selected text and insert into the focused X11 field using AT-SPI."""
import json
import os
import sys
import time
from collections import deque

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib
from Xlib import X, Xatom, display, error
from x11_shortcut import Shortcut


class TargetError(Exception):
    pass


class AuthorizationError(Exception):
    pass


AUTHORIZATION_ERROR = "The voice typing session is no longer authorized."
FOCUS_SETTLE_MS = 75
ATSPI_CALL_TIMEOUT_MS = 500
DELIVERY_BUDGET_SECONDS = 2.5


def send(value):
    print(json.dumps(value), flush=True)


def check_delivery_time(deadline):
    if time.monotonic() >= deadline:
        raise TargetError()


def children(node, deadline):
    check_delivery_time(deadline)
    for index in range(node.get_child_count()):
        check_delivery_time(deadline)
        yield node.get_child_at_index(index)


class Focus:
    def __init__(self):
        self.x = display.Display()
        self.root = self.x.screen().root
        self.shortcuts = {}
        self.held = None
        self.active_atom = self.x.intern_atom("_NET_ACTIVE_WINDOW")
        self.pid_atom = self.x.intern_atom("_NET_WM_PID")
        self.tokens = set()
        self.selections = {}
        self.selection_listener = None
        self.selection_timer = None
        self.next_selection_read = 0
        self.unadvanced_carets = {}
        self.focus_settles_at = 0
        self.input_fd = sys.stdin.fileno()
        os.set_blocking(self.input_fd, False)
        self.input = b""
        self.input_closed = False
        self.requests = deque()
        self.dispatch_source = None

    def window(self, allow_own=False):
        active = self.root.get_full_property(self.active_atom, Xatom.WINDOW)
        if active is None or len(active.value) != 1 or active.value[0] == 0:
            raise TargetError()
        xid = int(active.value[0])
        window = self.x.create_resource_object("window", xid)
        pid = window.get_full_property(self.pid_atom, Xatom.CARDINAL)
        if pid is None or len(pid.value) != 1 or (not allow_own and pid.value[0] == os.getppid()):
            raise TargetError()
        focused = self.x.get_input_focus().focus
        # Editors can use an input child window of their EWMH toplevel.
        while hasattr(focused, "id") and focused.id not in (xid, self.root.id):
            focused = focused.query_tree().parent
        if not hasattr(focused, "id") or focused.id != xid:
            raise TargetError()
        return xid, int(pid.value[0])

    @staticmethod
    def editable(node):
        states = node.get_state_set()
        required = (Atspi.StateType.FOCUSED, Atspi.StateType.EDITABLE, Atspi.StateType.ENABLED,
                    Atspi.StateType.SENSITIVE, Atspi.StateType.SHOWING)
        if node.get_role() not in (Atspi.Role.ENTRY, Atspi.Role.TEXT):
            raise TargetError()
        if not all(states.contains(state) for state in required) or any(
                states.contains(state) for state in (Atspi.StateType.DEFUNCT, Atspi.StateType.READ_ONLY)):
            raise TargetError()
        if not {"EditableText", "Text"}.issubset(node.get_interfaces()):
            raise TargetError()

    @staticmethod
    def caret(node):
        offset = node.get_caret_offset()
        count = node.get_character_count()
        if offset < 0 or offset > count:
            raise TargetError()
        if node.get_n_selections():
            raise TargetError()

        # The editable state covers the control. Explicit run attributes
        # can additionally mark locked spans on either side of the caret.
        for index in (offset - 1, offset):
            if 0 <= index < count:
                attributes, _, _ = node.get_attribute_run(index, False)
                if (attributes or {}).get("editable") == "false":
                    raise TargetError()
        return offset, count

    def locate(self, window, deadline, selection=False):
        frames = []
        for app in children(Atspi.get_desktop(0), deadline):
            if app is not None and app.get_process_id() == window[1]:
                frames.extend(frame for frame in children(app, deadline) if frame is not None
                              and frame.get_state_set().contains(Atspi.StateType.ACTIVE))
        if len(frames) != 1:
            raise TargetError()
        pending = frames[:]
        focused = None
        # Bound discovery on large trees. Descend through document containers,
        # but never choose an ambiguous or protected focused object.
        for _ in range(4096):
            if not pending:
                break
            check_delivery_time(deadline)
            node = pending.pop()
            states = node.get_state_set()
            if states.contains(Atspi.StateType.FOCUSED):
                if not selection:
                    self.editable(node)
                if focused is not None:
                    raise TargetError()
                focused = node
                continue
            if states.contains(Atspi.StateType.SHOWING):
                pending.extend(child for child in reversed(list(children(node, deadline))) if child is not None)
        if focused is None or pending or self.window() != window:
            raise TargetError()
        return frames[0], focused

    def selection_changed(self, *_args):
        self.next_selection_read = 0

    def start_selection(self, token):
        if not isinstance(token, str) or token in self.selections:
            raise ValueError("A selection observer is already active.")
        self.selections[token] = None
        if self.selection_timer is not None:
            self.next_selection_read = 0
            self.poll_selection()
            return
        try:
            listener = Atspi.EventListener.new(self.selection_changed, None)
            if listener.register("object:text-selection-changed"):
                self.selection_listener = listener
        except GLib.Error:
            pass  # A focused AT-SPI Text object can still be polled.
        self.selection_timer = GLib.timeout_add(100, self.poll_selection)
        self.poll_selection()

    def stop_selection(self, token):
        self.selections.pop(token, None)
        if self.selections:
            return
        if self.selection_timer is not None:
            GLib.source_remove(self.selection_timer)
            self.selection_timer = None
        if self.selection_listener is not None:
            listener, self.selection_listener = self.selection_listener, None
            try:
                listener.deregister("object:text-selection-changed")
            except GLib.Error:
                pass
        self.next_selection_read = 0

    @staticmethod
    def read_selection(node):
        if node.get_role() == Atspi.Role.PASSWORD_TEXT:
            return ""
        if "Text" not in node.get_interfaces() or node.get_state_set().contains(Atspi.StateType.DEFUNCT):
            return None
        count = node.get_n_selections()
        if count == 0:
            return ""
        if count > 0:
            selection = node.get_selection(0)
            if selection is not None and 0 <= selection.start_offset <= selection.end_offset:
                return node.get_text(selection.start_offset, selection.end_offset)
        return None

    def poll_selection(self):
        now = time.monotonic()
        if now < self.next_selection_read:
            return True
        self.next_selection_read = now + 0.35
        try:
            window = self.window(allow_own=True)
        except (TargetError, error.XError):
            return True
        # Electron controls leave the last external snapshot usable by Button.
        if window[1] == os.getppid():
            return True
        try:
            _, node = self.locate(window, now + 0.5, selection=True)
            text = self.read_selection(node)
            if not text or self.window(allow_own=True) != window:
                return True
        except (TargetError, GLib.Error, error.XError):
            return True
        for owner, previous in self.selections.items():
            if text != previous:
                self.selections[owner] = text
                send({"selection": owner, "text": text})
        return True

    def focus_is_settling(self):
        return self.held is not None or time.monotonic() < self.focus_settles_at

    def insert_after_grab(self, token, text, reply):
        next_update = 0

        def settle():
            nonlocal next_update
            self.x_event()
            try:
                self.require_authorization(token)
                outcome = None if self.focus_is_settling() else self.insert(token, text)
                if outcome is None:
                    # A held shortcut can outlast the host request timeout.
                    now = time.monotonic()
                    if now >= next_update:
                        send({**reply, "waiting": True})
                        next_update = now + 1
                    return True
                if outcome != "dispatched":
                    reply["outcome"] = outcome
            except AuthorizationError:
                reply["error"] = AUTHORIZATION_ERROR
            except (TargetError, GLib.Error, error.XError):
                reply["outcome"] = "unavailable"
            except Exception:
                reply["error"] = "The X11 accessibility service could not deliver text."
            send(reply)
            return False

        if settle():
            GLib.timeout_add(FOCUS_SETTLE_MS, settle)

    def verify(self, window, frame, node):
        if self.window() != window or not frame.get_state_set().contains(Atspi.StateType.ACTIVE):
            raise TargetError()
        # Focus events may still be queued while synchronous AT-SPI replies arrive.
        node.clear_cache()
        self.editable(node)

    def require_authorization(self, token):
        # Synchronous target discovery can delay the stdin watch. Read any
        # pending revocations without running other commands inside an insert.
        self.read_requests()
        if token not in self.tokens or self.input_closed or any(
                request.get("action") == "release" and request.get("token") == token
                for request in self.requests):
            raise AuthorizationError()

    def insert(self, token, text):
        # Bound discovery and dispatch separately from any wait for the shortcut.
        deadline = time.monotonic() + DELIVERY_BUDGET_SECONDS
        window = self.window()
        frame, node = self.locate(window, deadline)
        check_delivery_time(deadline)
        offset, before = self.caret(node)
        guard = self.unadvanced_carets.get(node)
        if guard is not None:
            guarded_offset, original_count = guard
            # With no selection, an insert grows the text. A fresh count that
            # matches the original can clear an unconfirmed insert.
            if offset == guarded_offset and (original_count is None or before != original_count):
                raise TargetError()
        check_delivery_time(deadline)
        if self.caret(node) != (offset, before):
            raise TargetError()
        self.x_event()
        if self.focus_is_settling():
            return None
        # Synchronous caret queries can run while the user changes focus.
        check_delivery_time(deadline)
        self.verify(window, frame, node)
        length = len(text.encode("utf-8"))
        check_delivery_time(deadline)
        self.require_authorization(token)
        # A lost reply can leave an applied edit at the original caret.
        # Guard that offset before dispatching so later chunks cannot overtake it.
        self.unadvanced_carets[node] = (offset, before)
        try:
            if not node.insert_text(offset, text, length):
                del self.unadvanced_carets[node]
                return "ambiguous"

            check_delivery_time(deadline)
            inserted = node.get_character_count() - before
            if inserted == 0:
                del self.unadvanced_carets[node]
            elif inserted > 0:
                # Once growth is observed, keep guarding this caret until it moves.
                self.unadvanced_carets[node] = (offset, None)
                if node.get_caret_offset() != offset:
                    del self.unadvanced_carets[node]
                elif not node.get_n_selections():
                    check_delivery_time(deadline)
                    self.verify(window, frame, node)
                    check_delivery_time(deadline)
                    self.require_authorization(token)
                    if node.set_caret_offset(offset + inserted):
                        del self.unadvanced_carets[node]
        except (AuthorizationError, TargetError, GLib.Error, error.XError):
            # The edit call was made. Focus loss or a lost reply can leave an edit behind.
            return "ambiguous"
        return "dispatched"

    def x_event(self, *_args):
        # Also called on a timer because synchronous Xlib replies can pull
        # events into the internal queue before the GLib fd watch sees them.
        while self.x.pending_events():
            event = self.x.next_event()
            if event.type not in (X.KeyPress, X.KeyRelease) or event.send_event:
                continue
            # A passive grab lasts until the activating key is released.
            # Auto-repeat can change its modifier mask while it is held.
            if event.type == X.KeyPress and not self.held:
                for binding in self.shortcuts.values():
                    if (event.detail, event.state & 0xff) in binding.grabs:
                        self.held = (event.detail, binding.value, binding.context)
                        break
            elif event.type == X.KeyRelease and self.held and self.held[0] == event.detail:
                _, value, context = self.held
                self.held = None
                self.focus_settles_at = time.monotonic() + FOCUS_SETTLE_MS / 1000
                send({"shortcut": value, "context": context})
        return True

    def read_requests(self):
        while not self.input_closed:
            try:
                data = os.read(self.input_fd, 65536)
            except BlockingIOError:
                break
            if not data:
                self.input_closed = True
                break
            self.input += data
        while b"\n" in self.input:
            line, self.input = self.input.split(b"\n", 1)
            self.requests.append(json.loads(line))
        if self.dispatch_source is None and (self.requests or self.input_closed):
            self.dispatch_source = GLib.idle_add(self.dispatch_requests, priority=GLib.PRIORITY_DEFAULT)

    def receive(self, *_args):
        self.read_requests()
        return not self.input_closed

    def dispatch_requests(self):
        while self.requests:
            self.handle(self.requests.popleft())
        self.dispatch_source = None
        if self.input_closed:
            loop.quit()
        return False

    def handle(self, message):
        reply = {"request": message["request"]}
        try:
            action = message["action"]
            token = message.get("token")
            if action == "shortcut-context":
                self.x_event()
                if token in self.shortcuts:
                    self.shortcuts[token].context = message["text"]
            elif action == "observe-selection":
                self.start_selection(token)
            elif action == "stop-selection":
                self.stop_selection(token)
            elif action == "authorize":
                if not isinstance(token, str) or token in self.tokens:
                    raise ValueError(AUTHORIZATION_ERROR)
                self.tokens.add(token)
            elif action == "insert":
                if token not in self.tokens:
                    raise ValueError(AUTHORIZATION_ERROR)
                text = message["text"]
                if "\0" in text:
                    raise ValueError("The accessibility service cannot insert null characters.")
                self.insert_after_grab(token, text, reply)
                return
            elif action == "release":
                self.tokens.discard(token)
                if not self.tokens:
                    self.unadvanced_carets.clear()
            elif action == "set-shortcut":
                self.x_event()
                binding = self.shortcuts.get(token) or Shortcut(self.x, self.root)
                others = set().union(*(other.grabs for other in self.shortcuts.values() if other is not binding))
                binding.set(message["text"], others)
                if binding.value:
                    self.shortcuts[token] = binding
                else:
                    self.shortcuts.pop(token, None)
            else:
                raise ValueError("Unknown accessibility request.")
        except ValueError as failure:
            reply["error"] = str(failure)
        except Exception:
            reply["error"] = ("The X11 accessibility service could not process the request. "
                              "Check the X11 session and AT-SPI accessibility settings.")
        send(reply)


if __name__ == "__main__":
    # Disable AT-SPI's application startup grace period so a stalled target
    # replies with a recoverable error within the host's helper deadline.
    Atspi.set_timeout(ATSPI_CALL_TIMEOUT_MS, 0)
    Atspi.init()
    focus = Focus()
    GLib.io_add_watch(focus.x.fileno(), GLib.PRIORITY_DEFAULT, GLib.IO_IN, focus.x_event)
    GLib.io_add_watch(focus.input_fd, GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP, focus.receive)
    GLib.timeout_add(75, focus.x_event)
    send({"ready": True})
    loop = GLib.MainLoop()
    loop.run()
