#!/usr/bin/env python3
"""uinput helper for firefox-claude (see PROTOCOL.md, "Real input (v2)").

Python 3, stdlib only.  Reads one JSON request per line on stdin, writes one
JSON reply per line on stdout.  Diagnostics go to stderr.  stdout carries ONLY
protocol JSON lines.

  python3 -I server/uinput_helper.py [--dry-run]

--dry-run never opens /dev/uinput; every input_event is logged to stderr as
{"type":..,"code":..,"value":..}.
"""
import fcntl
import glob
import json
import os
import signal
import struct
import sys
import time

# ---------------------------------------------------------------- constants
EV_SYN, EV_KEY, EV_REL, EV_ABS = 0x00, 0x01, 0x02, 0x03
SYN_REPORT = 0
ABS_X, ABS_Y = 0x00, 0x01
REL_HWHEEL, REL_WHEEL = 0x06, 0x08
BTN_LEFT, BTN_RIGHT, BTN_MIDDLE = 0x110, 0x111, 0x112
BUS_VIRTUAL = 0x06
ABS_MAX = 32767
# GNOME drops keys that are held or spaced too briefly (ydotool defaults to 20ms + 20ms).
KEY_HOLD_S = 0.02
KEY_GAP_S = 0.02
KEY_ESC, KEY_MICMUTE = 1, 248

# ioctl number encoding (linux/ioctl.h, asm-generic): dir<<30 | size<<16 | type<<8 | nr
# dir: _IOC_NONE=0, _IOC_WRITE=1.
_IOC_WRITE = 1


def _IOC(d, t, nr, size):
    return (d << 30) | (size << 16) | (ord(t) << 8) | nr


def _IO(t, nr):
    return _IOC(0, t, nr, 0)


def _IOW(t, nr, size):
    return _IOC(_IOC_WRITE, t, nr, size)


# struct uinput_setup { struct input_id id{u16 bustype,vendor,product,version};
#                       char name[80]; __u32 ff_effects_max; }  = 8 + 80 + 4 = 92
SETUP_FMT = "=HHHH80sI"
# struct uinput_abs_setup { __u16 code; (2 pad) struct input_absinfo{s32 value,minimum,
#   maximum,fuzz,flat,resolution}; } = 4 + 24 = 28
ABS_SETUP_FMT = "=H2x6i"
# struct input_event on x86_64: struct timeval (2 x long) + u16 type + u16 code + s32 value = 24.
# Native mode (no "=" prefix) on purpose: "=" would make long 4 bytes and give 16.
EVENT_FMT = "llHHi"

UI_DEV_CREATE = _IO("U", 1)
UI_DEV_DESTROY = _IO("U", 2)
UI_DEV_SETUP = _IOW("U", 3, struct.calcsize(SETUP_FMT))
UI_ABS_SETUP = _IOW("U", 4, struct.calcsize(ABS_SETUP_FMT))
# UI_SET_*BIT = _IOW('U', n, int)
_INT = struct.calcsize("i")
UI_SET_EVBIT = _IOW("U", 100, _INT)
UI_SET_KEYBIT = _IOW("U", 101, _INT)
UI_SET_RELBIT = _IOW("U", 102, _INT)
UI_SET_ABSBIT = _IOW("U", 103, _INT)

# ---------------------------------------------------------------- key tables
_names = {}
for _i, _c in enumerate("1234567890"):
    _names[_c] = 2 + _i
for _c, _k in zip("qwertyuiop", range(16, 26)):
    _names[_c] = _k
for _c, _k in zip("asdfghjkl", range(30, 39)):
    _names[_c] = _k
for _c, _k in zip("zxcvbnm", range(44, 51)):
    _names[_c] = _k
# unshifted punctuation (US layout)
_names.update({"-": 12, "=": 13, "[": 26, "]": 27, ";": 39, "'": 40, "`": 41,
               "\\": 43, ",": 51, ".": 52, "/": 53})
BASE_KEYS = dict(_names)  # characters typed without shift
LETTERS = {_k for _c, _k in _names.items() if _c.isalpha()}
SHIFTED = {"!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7",
           "*": "8", "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]",
           ":": ";", '"': "'", "~": "`", "|": "\\", "<": ",", ">": ".", "?": "/"}

KEY_CTRL, KEY_SHIFT, KEY_ALT, KEY_SUPER = 29, 42, 56, 125
MODIFIERS = {"ctrl": KEY_CTRL, "control": KEY_CTRL, "shift": KEY_SHIFT,
             "alt": KEY_ALT, "super": KEY_SUPER, "meta": KEY_SUPER, "win": KEY_SUPER}

NAMED_KEYS = {
    "enter": 28, "return": 28, "escape": KEY_ESC, "esc": KEY_ESC, "tab": 15,
    "backspace": 14, "delete": 111, "del": 111, "space": 57, "home": 102,
    "end": 107, "pageup": 104, "pagedown": 109, "arrowup": 103, "arrowdown": 108,
    "arrowleft": 105, "arrowright": 106, "up": 103, "down": 108, "left": 105,
    "right": 106, "insert": 110,
}
for _n in range(1, 11):
    NAMED_KEYS["f%d" % _n] = 58 + _n
NAMED_KEYS["f11"] = 87
NAMED_KEYS["f12"] = 88

# One light per keyboard; the desktop keeps them all the same.
CAPS_LIGHTS = "/sys/class/leds/*::capslock/brightness"

BUTTONS = {"left": BTN_LEFT, "right": BTN_RIGHT, "middle": BTN_MIDDLE}


class ReqError(Exception):
    pass


def resolve_key(name):
    """Return (keycode, needs_shift) for a combo key name."""
    low = name.lower()
    if low in NAMED_KEYS:
        return NAMED_KEYS[low], False
    if len(name) == 1:
        if low in BASE_KEYS:
            return BASE_KEYS[low], False
        if name in SHIFTED:
            return BASE_KEYS[SHIFTED[name]], True
    raise ReqError("Unknown key name: %r" % name)


def char_keys(ch):
    """Return (keycode, needs_shift) for a typed character, or None."""
    if ch == "\n":
        return 28, False
    if ch == "\t":
        return 15, False
    if ch == " ":
        return 57, False
    if ch in BASE_KEYS:
        return BASE_KEYS[ch], False
    if ch.isascii() and ch.isalpha() and ch.isupper():
        return BASE_KEYS[ch.lower()], True
    if ch in SHIFTED:
        return BASE_KEYS[SHIFTED[ch]], True
    return None


def caps_lock():
    """Is Caps Lock on? Also False when there is no light to tell."""
    for path in glob.glob(CAPS_LIGHTS):
        try:
            with open(path) as f:
                if f.read().strip() != "0":
                    return True
        except OSError:
            pass
    return False


# ---------------------------------------------------------------- devices
class Output:
    def __init__(self, dry_run):
        self.dry = dry_run
        self.fd = None
        self.kfd = None
        self.held_keys = set()
        self.held_buttons = set()
        self.created = []

    # -- low level
    def _ioctl(self, fd, req, arg=0):
        fcntl.ioctl(fd, req, arg)

    def open(self):
        if self.dry:
            return
        self.fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        self.kfd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        self._setup_pointer()
        self._setup_keyboard()

    def _setup_dev(self, fd, name):
        setup = struct.pack(SETUP_FMT, BUS_VIRTUAL, 0x1209, 0xFC01, 1,
                            name.encode(), 0)
        self._ioctl(fd, UI_DEV_SETUP, setup)
        self._ioctl(fd, UI_DEV_CREATE)
        self.created.append(fd)

    def _setup_pointer(self):
        fd = self.fd
        for ev in (EV_SYN, EV_ABS, EV_KEY, EV_REL):
            self._ioctl(fd, UI_SET_EVBIT, ev)
        for a in (ABS_X, ABS_Y):
            self._ioctl(fd, UI_SET_ABSBIT, a)
            self._ioctl(fd, UI_ABS_SETUP, struct.pack(ABS_SETUP_FMT, a, 0, 0, ABS_MAX, 0, 0, 0))
        for b in (BTN_LEFT, BTN_RIGHT, BTN_MIDDLE):
            self._ioctl(fd, UI_SET_KEYBIT, b)
        for r in (REL_WHEEL, REL_HWHEEL):
            self._ioctl(fd, UI_SET_RELBIT, r)
        self._setup_dev(fd, "firefox-claude pointer")

    def _setup_keyboard(self):
        fd = self.kfd
        for ev in (EV_SYN, EV_KEY):
            self._ioctl(fd, UI_SET_EVBIT, ev)
        for k in range(KEY_ESC, KEY_MICMUTE + 1):
            self._ioctl(fd, UI_SET_KEYBIT, k)
        self._setup_dev(fd, "firefox-claude keyboard")

    def close(self):
        try:
            self.release_all()
        except Exception as e:  # noqa
            log("release_all failed: %s" % e)
        for fd in self.created:
            try:
                self._ioctl(fd, UI_DEV_DESTROY)
            except OSError:
                pass
        for fd in (self.fd, self.kfd):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        self.created = []
        self.fd = self.kfd = None

    # -- events
    def emit(self, dev, etype, code, value):
        if self.dry:
            sys.stderr.write(json.dumps({"type": etype, "code": code, "value": value}) + "\n")
            sys.stderr.flush()
            return
        fd = self.fd if dev == "p" else self.kfd
        now = time.time()
        sec = int(now)
        os.write(fd, struct.pack(EVENT_FMT, sec, int((now - sec) * 1e6), etype, code, value))

    def caps(self):
        return not self.dry and caps_lock()

    def syn(self, dev):
        self.emit(dev, EV_SYN, SYN_REPORT, 0)

    def key(self, code, down):
        if down:
            self.held_keys.add(code)
        else:
            self.held_keys.discard(code)
        self.emit("k", EV_KEY, code, 1 if down else 0)
        self.syn("k")

    def button(self, code, down):
        if down:
            self.held_buttons.add(code)
        else:
            self.held_buttons.discard(code)
        self.emit("p", EV_KEY, code, 1 if down else 0)
        self.syn("p")

    def release_all(self):
        for k in sorted(self.held_keys, reverse=True):
            self.key(k, False)
        for b in sorted(self.held_buttons):
            self.button(b, False)


def log(msg):
    sys.stderr.write("uinput_helper: %s\n" % msg)
    sys.stderr.flush()


def reply(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


# ---------------------------------------------------------------- commands
def need_int(req, name, default=None):
    v = req.get(name, default)
    if isinstance(v, bool) or not isinstance(v, int):
        raise ReqError("%r must be an integer" % name)
    return v


def cmd_move(out, req):
    x, y = need_int(req, "x"), need_int(req, "y")
    if not (0 <= x <= ABS_MAX and 0 <= y <= ABS_MAX):
        raise ReqError("x and y must be within 0..%d" % ABS_MAX)
    out.emit("p", EV_ABS, ABS_X, x)
    out.emit("p", EV_ABS, ABS_Y, y)
    out.syn("p")


def cmd_button(out, req):
    name = req.get("button", "left")
    if name not in BUTTONS:
        raise ReqError("button must be left, right or middle")
    action = req.get("action", "click")
    if action not in ("down", "up", "click"):
        raise ReqError("action must be down, up or click")
    count = need_int(req, "count", 1)
    if count not in (1, 2):
        raise ReqError("count must be 1 or 2")
    code = BUTTONS[name]
    if action == "down":
        out.button(code, True)
    elif action == "up":
        out.button(code, False)
    else:
        for i in range(count):
            if i:
                time.sleep(0.06)
            out.button(code, True)
            time.sleep(0.02)
            out.button(code, False)


def cmd_wheel(out, req):
    dy, dx = need_int(req, "dy", 0), need_int(req, "dx", 0)
    if dy == 0 and dx == 0:
        return  # nothing to scroll
    # positive dy = scroll DOWN = negative REL_WHEEL; positive dx = right = positive REL_HWHEEL
    if dy:
        out.emit("p", EV_REL, REL_WHEEL, -dy)
    if dx:
        out.emit("p", EV_REL, REL_HWHEEL, dx)
    out.syn("p")


def parse_combo(combo):
    if not isinstance(combo, str) or not combo.strip():
        raise ReqError("combo must be a non-empty string")
    if combo.endswith("+"):
        head = combo[:-1]
        parts = [p for p in head.split("+") if p != ""] if head else []
        parts.append("+")
    else:
        parts = combo.split("+")
    if any(p == "" for p in parts):
        raise ReqError("Malformed combo: %r" % combo)
    mods = []
    for p in parts[:-1]:
        m = MODIFIERS.get(p.lower())
        if m is None:
            raise ReqError("Unknown modifier: %r" % p)
        mods.append(m)
    # modifier-only combos (e.g. "super") are allowed
    last = parts[-1]
    if last.lower() in MODIFIERS and len(parts) == 1:
        return [MODIFIERS[last.lower()]]
    code, shift = resolve_key(last)
    if shift and KEY_SHIFT not in mods:
        mods.append(KEY_SHIFT)
    return mods + [code]


def cmd_key(out, req):
    seq = parse_combo(req.get("combo"))
    # Caps Lock turns shift around for letters, except in shortcuts.
    if seq[-1] in LETTERS and not set(seq[:-1]) - {KEY_SHIFT} and out.caps():
        seq = seq[-1:] if len(seq) > 1 else [KEY_SHIFT] + seq
    for k in seq:
        out.key(k, True)
        time.sleep(KEY_HOLD_S)
    for k in reversed(seq):
        out.key(k, False)
        time.sleep(0.005)
    time.sleep(KEY_GAP_S)


def cmd_type(out, req):
    text = req.get("text")
    if not isinstance(text, str):
        raise ReqError("text must be a string")
    plan, bad = [], []
    for ch in text:
        r = char_keys(ch)
        if r is None:
            if ch not in bad:
                bad.append(ch)
        else:
            plan.append(r)
    if bad:
        raise ReqError("Cannot type these characters on a US layout: " +
                       ", ".join("%r" % c for c in bad) +
                       " (nothing was typed)")
    caps = out.caps()
    for code, shift in plan:
        if caps and code in LETTERS:
            shift = not shift
        if shift:
            out.key(KEY_SHIFT, True)
            time.sleep(0.005)
        out.key(code, True)
        time.sleep(KEY_HOLD_S)
        out.key(code, False)
        if shift:
            out.key(KEY_SHIFT, False)
        time.sleep(KEY_GAP_S)


COMMANDS = {"move": cmd_move, "button": cmd_button, "wheel": cmd_wheel,
            "key": cmd_key, "type": cmd_type, "ping": lambda out, req: None}


def handle(out, line):
    rid = None
    try:
        try:
            req = json.loads(line)
        except ValueError as e:
            raise ReqError("Bad JSON: %s" % e)
        if not isinstance(req, dict):
            raise ReqError("Request must be a JSON object")
        rid = req.get("id")
        cmd = req.get("cmd")
        fn = COMMANDS.get(cmd) if isinstance(cmd, str) else None
        if fn is None:
            raise ReqError("Unknown cmd: %r" % (cmd,))
        fn(out, req)
        return {"id": rid, "ok": True}
    except ReqError as e:
        return {"id": rid, "ok": False, "error": str(e)}
    except Exception as e:  # never crash on a request
        return {"id": rid, "ok": False, "error": "Internal error: %s" % e}


def _on_term(signum, frame):
    raise SystemExit(0)


def main(argv):
    dry = "--dry-run" in argv
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = Output(dry)
    signal.signal(signal.SIGTERM, _on_term)
    signal.signal(signal.SIGINT, _on_term)
    try:
        try:
            out.open()
        except OSError as e:
            log("cannot open/create uinput devices: %s" % e)
            out.close()
            reply({"ready": False, "error":
                   "No access to /dev/uinput. Run: pkexec %s/scripts/setup-real-input.sh" % here})
            return 1
        if not dry:
            time.sleep(1.0)  # let the compositor pick up the new devices
        reply({"ready": True})
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            reply(handle(out, line))
        return 0
    except SystemExit:
        return 0
    finally:
        # don't let a second signal interrupt the cleanup
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        out.close()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
