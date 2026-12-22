import importlib.util
import json
import os
import struct
import subprocess
import sys
import tempfile
import time
import unittest

HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "uinput_helper.py")
EV_SYN, EV_KEY, EV_REL, EV_ABS = 0, 1, 2, 3
BTN_LEFT = 0x110
KEY_LEFTSHIFT, KEY_LEFTCTRL, KEY_T, KEY_H, KEY_1, KEY_I = 42, 29, 20, 35, 2, 23


def run(requests, raw=None):
    """Run helper in dry-run; return (replies, events, returncode)."""
    inp = raw if raw is not None else "".join(json.dumps(r) + "\n" for r in requests)
    p = subprocess.run([sys.executable, "-I", HELPER, "--dry-run"], input=inp,
                       capture_output=True, text=True, timeout=30)
    lines = p.stdout.splitlines()
    replies = [json.loads(l) for l in lines]
    events = []
    for l in p.stderr.splitlines():
        try:
            d = json.loads(l)
        except ValueError:
            continue
        if isinstance(d, dict) and "type" in d:
            events.append((d["type"], d["code"], d["value"]))
    return replies, events, p.returncode


def nosyn(events):
    return [e for e in events if e[0] != EV_SYN]


class HelperTest(unittest.TestCase):
    def test_struct_sizes_and_ioctls(self):
        spec = importlib.util.spec_from_file_location("uinput_helper", HELPER)
        m = importlib.util.module_from_spec(spec)
        sys.dont_write_bytecode = True
        spec.loader.exec_module(m)
        self.assertEqual(struct.calcsize(m.EVENT_FMT), 24)
        self.assertEqual(m.UI_DEV_SETUP, 0x405C5503)
        self.assertEqual(m.UI_ABS_SETUP, 0x401C5504)

    def test_ready_and_ping(self):
        r, ev, rc = run([{"id": 1, "cmd": "ping"}])
        self.assertEqual(r[0], {"ready": True})
        self.assertEqual(r[1], {"id": 1, "ok": True})
        self.assertEqual(rc, 0)
        self.assertEqual(ev, [])

    def test_move(self):
        r, ev, _ = run([{"id": 1, "cmd": "move", "x": 100, "y": 200}])
        self.assertTrue(r[1]["ok"])
        self.assertEqual(ev, [(EV_ABS, 0, 100), (EV_ABS, 1, 200), (EV_SYN, 0, 0)])

    def test_move_out_of_range(self):
        r, ev, _ = run([{"id": 1, "cmd": "move", "x": 40000, "y": 0}])
        self.assertFalse(r[1]["ok"])
        self.assertEqual(ev, [])

    def test_click(self):
        r, ev, _ = run([{"id": 1, "cmd": "button", "button": "left", "action": "click"}])
        self.assertTrue(r[1]["ok"])
        self.assertEqual(ev, [(EV_KEY, BTN_LEFT, 1), (EV_SYN, 0, 0),
                              (EV_KEY, BTN_LEFT, 0), (EV_SYN, 0, 0)])

    def test_double_click(self):
        r, ev, _ = run([{"id": 1, "cmd": "button", "button": "left", "action": "click", "count": 2}])
        self.assertTrue(r[1]["ok"])
        self.assertEqual(ev, [(EV_KEY, BTN_LEFT, 1), (EV_SYN, 0, 0),
                              (EV_KEY, BTN_LEFT, 0), (EV_SYN, 0, 0)] * 2)

    def test_wheel_down_is_negative(self):
        r, ev, _ = run([{"id": 1, "cmd": "wheel", "dy": 3, "dx": 0}])
        self.assertTrue(r[1]["ok"])
        self.assertEqual(ev, [(EV_REL, 8, -3), (EV_SYN, 0, 0)])

    def test_key_combo(self):
        r, ev, _ = run([{"id": 1, "cmd": "key", "combo": "ctrl+shift+t"}])
        self.assertTrue(r[1]["ok"])
        self.assertEqual(nosyn(ev), [
            (EV_KEY, KEY_LEFTCTRL, 1), (EV_KEY, KEY_LEFTSHIFT, 1), (EV_KEY, KEY_T, 1),
            (EV_KEY, KEY_T, 0), (EV_KEY, KEY_LEFTSHIFT, 0), (EV_KEY, KEY_LEFTCTRL, 0)])
        self.assertEqual(len(ev), 12)  # SYN after each

    def test_type_shift(self):
        r, ev, _ = run([{"id": 1, "cmd": "type", "text": "Hi!"}])
        self.assertTrue(r[1]["ok"])
        self.assertEqual(nosyn(ev), [
            (EV_KEY, KEY_LEFTSHIFT, 1), (EV_KEY, KEY_H, 1), (EV_KEY, KEY_H, 0), (EV_KEY, KEY_LEFTSHIFT, 0),
            (EV_KEY, KEY_I, 1), (EV_KEY, KEY_I, 0),
            (EV_KEY, KEY_LEFTSHIFT, 1), (EV_KEY, KEY_1, 1), (EV_KEY, KEY_1, 0), (EV_KEY, KEY_LEFTSHIFT, 0)])

    def test_key_timing(self):
        # 20ms hold + 20ms gap per character, and the same for a combo
        for req, keys in (({"cmd": "type", "text": "a" * 10}, 10), ({"cmd": "key", "combo": "a"}, 1)):
            p = subprocess.Popen([sys.executable, "-I", HELPER, "--dry-run"], stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            try:
                p.stdout.readline()
                start = time.monotonic()
                p.stdin.write(json.dumps(dict(req, id=1)) + "\n")
                p.stdin.flush()
                self.assertTrue(json.loads(p.stdout.readline())["ok"])
                self.assertGreaterEqual(time.monotonic() - start, keys * 0.04)
            finally:
                p.communicate(timeout=10)

    def test_caps_lock_turns_shift_around_for_letters(self):
        spec = importlib.util.spec_from_file_location("uinput_helper", HELPER)
        m = importlib.util.module_from_spec(spec)
        sys.dont_write_bytecode = True
        spec.loader.exec_module(m)

        class Out(m.Output):
            def __init__(self):
                super().__init__(False)
                self.sent = []

            def emit(self, dev, etype, code, value):
                self.sent.append((etype, code, value))

        def pressed(fn, req):
            out = Out()
            fn(out, req)
            return [c for t, c, v in out.sent if t == EV_KEY and v == 1]

        with tempfile.TemporaryDirectory() as tmp:
            m.CAPS_LIGHTS = os.path.join(tmp, "*::capslock", "brightness")
            os.mkdir(os.path.join(tmp, "input1::capslock"))
            light = os.path.join(tmp, "input1::capslock", "brightness")
            shift = KEY_LEFTSHIFT
            for on, typed, letter, big in (("0", [shift, KEY_H, KEY_I, shift, KEY_1], [KEY_I], [shift, KEY_I]),
                                           ("1", [KEY_H, shift, KEY_I, shift, KEY_1], [shift, KEY_I], [KEY_I])):
                with open(light, "w") as f:
                    f.write(on + "\n")
                self.assertEqual(pressed(m.cmd_type, {"text": "Hi!"}), typed)
                self.assertEqual(pressed(m.cmd_key, {"combo": "i"}), letter)
                self.assertEqual(pressed(m.cmd_key, {"combo": "shift+i"}), big)
                self.assertEqual(pressed(m.cmd_key, {"combo": "ctrl+t"}), [KEY_LEFTCTRL, KEY_T])
                self.assertEqual(pressed(m.cmd_key, {"combo": "enter"}), [28])
            os.remove(light)
            self.assertEqual(pressed(m.cmd_type, {"text": "i"}), [KEY_I])

    def test_type_untypable_types_nothing(self):
        r, ev, _ = run([{"id": 1, "cmd": "type", "text": "h\u00e9llo"}])
        self.assertFalse(r[1]["ok"])
        self.assertIn("\u00e9", r[1]["error"])
        self.assertEqual(ev, [])

    def test_bad_json_and_unknown_cmd(self):
        raw = 'not json\n{"id":5,"cmd":"nope"}\n{"id":6,"cmd":"ping"}\n'
        r, _, rc = run(None, raw=raw)
        self.assertFalse(r[1]["ok"])
        self.assertFalse(r[2]["ok"])
        self.assertEqual(r[2]["id"], 5)
        self.assertEqual(r[3], {"id": 6, "ok": True})
        self.assertEqual(rc, 0)

    def test_eof_exit_zero(self):
        r, _, rc = run([])
        self.assertEqual(r, [{"ready": True}])
        self.assertEqual(rc, 0)

    def test_eof_releases_held(self):
        _, ev, rc = run([{"id": 1, "cmd": "button", "button": "left", "action": "down"}])
        self.assertEqual(nosyn(ev), [(EV_KEY, BTN_LEFT, 1), (EV_KEY, BTN_LEFT, 0)])
        self.assertEqual(rc, 0)

    def test_sigterm_releases_held_and_replies_live(self):
        p = subprocess.Popen([sys.executable, "-I", HELPER, "--dry-run"], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertEqual(json.loads(p.stdout.readline()), {"ready": True})
            p.stdin.write('{"id":1,"cmd":"button","button":"right","action":"down"}\n')
            p.stdin.flush()
            self.assertTrue(json.loads(p.stdout.readline())["ok"])
            p.terminate()
            _, err = p.communicate(timeout=10)
        finally:
            p.kill()
        values = [d["value"] for d in map(json.loads, err.splitlines()) if d["type"] == EV_KEY]
        self.assertEqual(values, [1, 0])
        self.assertEqual(p.returncode, 0)


if __name__ == "__main__":
    unittest.main()
