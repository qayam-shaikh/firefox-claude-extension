"""Tests for scripts/trusted-input.py, against fake files in a temporary folder only.

remove-real-input.sh changes device rules and needs root, so its text is checked,
it is never run.
"""
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
# Runs the script with the real snap launcher folder hidden, so nothing on this
# computer leaks into a test. FAIL_REPLACE=name makes the rename onto it fail.
WRAPPER = """
import os, pathlib, runpy, sys
is_file = pathlib.Path.is_file
pathlib.Path.is_file = lambda p, *a, **k: not str(p).startswith("/var/lib/snapd/") and is_file(p, *a, **k)
fail = os.environ.get("FAIL_REPLACE")
if fail:
    replace = os.replace
    def broken(src, dst, **k):
        if os.path.basename(dst) == fail:
            raise OSError("interrupted")
        replace(src, dst, **k)
    os.replace = broken
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""

DEB = """[Desktop Entry]
Name=Firefox
Exec=firefox %u
Type=Application

[Desktop Action new-window]
Exec=firefox --new-window %u
"""
SNAP = ("[Desktop Entry]\nExec=env BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/"
        "firefox_firefox.desktop /snap/bin/firefox %u\n")
PREF = 'user_pref("remote.prefs.recommended", false); // firefox-claude\n'


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="trusted input ")  # path with a space
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.home = self.root / "my home"
        self.data = self.home / ".local/share"
        self.system = self.root / "system share"
        self.apps = self.data / "applications"
        self.moz = self.home / ".mozilla/firefox"
        self.profile = self.add_profile("abc.default release")
        self.ini("[Profile0]\nPath=abc.default release\nIsRelative=1\nDefault=1\n")

    def add_profile(self, name):
        path = self.moz / name
        path.mkdir(parents=True)
        return path

    def ini(self, text, name="profiles.ini"):
        (self.moz / name).write_text(text)

    def put(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode())
        return path

    def launcher(self, text=DEB, name="firefox.desktop"):
        return self.put(self.system / "applications" / name, text)

    def mine(self, name="firefox.desktop"):
        return self.apps / name

    def run_script(self, *args, **extra):
        env = {"HOME": str(self.home), "XDG_DATA_HOME": str(self.data),
               "XDG_DATA_DIRS": str(self.system), "PATH": os.environ["PATH"], **extra}
        p = subprocess.run([sys.executable, "-I", "-c", WRAPPER, str(SCRIPTS / "trusted-input.py"), *args],
                           env=env, capture_output=True, text=True, timeout=30)
        return p.returncode, p.stdout + p.stderr

    def enable(self, port=47829):
        return self.run_script("enable", str(port))

    def disable(self):
        return self.run_script("disable")

    def ports(self, path):
        return re.findall(r"--remote-debugging-port=(\d+)", path.read_text())


class Ports(Base):
    def test_other_port_on_created_launcher(self):
        self.launcher()
        self.enable()
        before = self.mine().read_text()
        code, out = self.enable(47830)
        self.assertEqual(code, 0, out)
        # only the port and the checksum in the mark line differ
        sums = re.compile("created=[0-9a-f]{64}")
        self.assertEqual(sums.sub("", self.mine().read_text()), sums.sub("", before.replace("47829", "47830")))
        self.disable()
        self.assertFalse(self.mine().exists())

    def test_other_port_twice_on_own_launcher(self):
        self.launcher()
        own = DEB.replace("Name=Firefox", "Name=Mine").replace("\n", "\r\n").rstrip()
        self.put(self.mine(), own)
        self.enable()
        self.enable(47830)
        code, out = self.enable(47831)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.ports(self.mine()), ["47831", "47831"])
        self.disable()
        self.assertEqual(self.mine().read_bytes(), own.encode())

    def test_same_port_twice(self):
        self.launcher()
        self.enable()
        before = self.mine().read_bytes()
        code, out = self.enable()
        self.assertEqual(code, 0)
        self.assertIn("Already enabled", out)
        self.assertEqual(self.mine().read_bytes(), before)

    def test_launcher_without_system_counterpart_follows_the_port(self):
        self.launcher()
        self.enable()
        (self.system / "applications/firefox.desktop").unlink()
        self.launcher(SNAP, "firefox_firefox.desktop")
        self.enable(47830)
        self.assertEqual(self.ports(self.mine()), ["47830", "47830"])

    def test_user_removed_the_flag(self):
        self.launcher()
        self.enable()
        self.put(self.mine(), self.mine().read_text().replace(" --remote-debugging-port=47829", ""))
        code, out = self.enable()
        self.assertNotIn("Already enabled", out)
        self.assertEqual(self.ports(self.mine()), ["47829", "47829"])

    def test_user_changed_the_port_by_hand(self):
        self.launcher()
        self.enable()
        self.put(self.mine(), self.mine().read_text().replace("port=47829 %", "port=5000 %"))
        before = self.mine().read_bytes()
        code, out = self.enable(47830)
        self.assertNotEqual(code, 0, out)
        self.assertEqual(self.mine().read_bytes(), before)
        code, out = self.disable()
        self.assertEqual(self.ports(self.mine()), ["5000"])
        self.assertIn("still has a --remote-debugging-port", out)

    def test_user_edit_is_kept(self):
        self.launcher()
        self.enable()
        self.put(self.mine(), self.mine().read_text() + "X-Mine=1\n")
        self.enable(47830)
        self.disable()
        self.assertEqual(self.mine().read_text(), DEB + "X-Mine=1\n")


class Disable(Base):
    def test_without_enable(self):
        self.launcher()
        code, out = self.disable()
        self.assertEqual(code, 0)
        self.assertIn("Nothing to undo", out)
        self.assertFalse(self.apps.exists())

    def test_twice(self):
        self.launcher()
        self.enable()
        self.disable()
        code, out = self.disable()
        self.assertIn("Nothing to undo", out)
        self.assertNotIn("Trusted input disabled", out)

    def test_profile_outside_the_profile_folder(self):
        self.launcher()
        outside = self.root / "other place/prof"
        outside.mkdir(parents=True)
        self.ini(f"[Profile0]\nPath={outside}\nIsRelative=0\nDefault=1\n")
        self.enable()
        self.assertEqual((outside / "user.js").read_text(), PREF)
        self.disable()
        self.assertFalse((outside / "user.js").exists())


class UserJs(Base):
    def setUp(self):
        super().setUp()
        self.launcher()
        self.js = self.profile / "user.js"

    def test_already_true_is_warned_about(self):
        text = 'user_pref("remote.prefs.recommended", true);\n'
        self.put(self.js, text)
        code, out = self.enable()
        self.assertIn("WARNING", out)
        self.assertEqual(self.js.read_text(), text)

    def test_already_false_is_not_called_a_problem(self):
        self.put(self.js, "user_pref('remote.prefs.recommended', false);\n")
        code, out = self.enable()
        self.assertNotIn("must be false", out)
        self.assertNotIn("WARNING", out)
        self.assertIn("already false", out)

    def test_commented_out_line_does_not_count(self):
        for text in ('// user_pref("remote.prefs.recommended", true);\n',
                     '/*\nuser_pref("remote.prefs.recommended", true);\n*/\n'):
            self.put(self.js, text)
            self.enable()
            self.assertEqual(self.js.read_text(), text + PREF)
            self.disable()
            self.assertEqual(self.js.read_text(), text)

    def test_crlf_and_other_bytes_are_kept(self):
        text = b'user_pref("a", "\xff");\r\n'
        self.js.write_bytes(text)
        code, out = self.enable()
        self.assertEqual(code, 0, out)
        self.disable()
        self.assertEqual(self.js.read_bytes(), text)

    def test_nothing_left_behind_when_no_launcher_could_be_changed(self):
        self.launcher("[Desktop Entry]\nExec=something-else\n")
        code, out = self.enable()
        self.assertNotEqual(code, 0)
        self.assertFalse(self.js.exists())

    def test_several_profiles(self):
        second = self.add_profile("two")
        self.ini("[AAAA]\nDefault=two\n[BBBB]\nDefault=abc.default release\n", "installs.ini")
        self.enable()
        self.assertTrue((second / "user.js").exists() and self.js.exists())
        self.disable()
        self.assertFalse((second / "user.js").exists() or self.js.exists())


class Launchers(Base):
    def test_snap(self):
        self.launcher(SNAP, "firefox_firefox.desktop")
        self.enable()
        self.assertIn("/snap/bin/firefox --remote-debugging-port=47829 %u",
                      self.mine("firefox_firefox.desktop").read_text())

    def test_esr_and_quoted_path_with_spaces(self):
        self.launcher('[Desktop Entry]\nExec="/opt/firefox nightly/firefox" %u\n', "firefox-esr.desktop")
        self.enable()
        self.assertIn('Exec="/opt/firefox nightly/firefox" --remote-debugging-port=47829 %u',
                      self.mine("firefox-esr.desktop").read_text())

    def test_flatpak_command_is_not_broken(self):
        self.launcher()
        text = "[Desktop Entry]\nExec=flatpak run --command=firefox org.mozilla.firefox %u\n"
        self.put(self.mine(), text)
        code, out = self.enable()
        self.assertNotEqual(code, 0, out)
        self.assertEqual(self.mine().read_text(), text)


class SafeWrites(Base):
    def setUp(self):
        super().setUp()
        self.launcher()

    def test_interrupted_write_leaves_the_old_file(self):
        self.put(self.mine(), DEB)
        js = self.put(self.profile / "user.js", "// mine\n")
        for name, path, old in (("user.js", js, "// mine\n"), ("firefox.desktop", self.mine(), DEB)):
            code, out = self.run_script("enable", "47829", FAIL_REPLACE=name)
            self.assertNotEqual(code, 0, out)
            self.assertEqual(path.read_text(), old)
            self.assertEqual(sorted(p.name for p in path.parent.iterdir()), [path.name])

    def test_symlinks_and_modes_are_kept(self):
        real_launcher = self.put(self.root / "dot files/ff.desktop", DEB)
        real_js = self.put(self.root / "dot files/user.js", "")
        real_launcher.chmod(0o750)
        real_js.chmod(0o640)
        self.apps.mkdir(parents=True)
        self.mine().symlink_to(real_launcher)
        (self.profile / "user.js").symlink_to(real_js)
        for action in (self.enable, lambda: self.enable(47830), self.disable):
            action()
            self.assertTrue(self.mine().is_symlink())
            self.assertTrue((self.profile / "user.js").is_symlink())
            self.assertEqual(stat.S_IMODE(real_launcher.stat().st_mode), 0o750)
            self.assertEqual(stat.S_IMODE(real_js.stat().st_mode), 0o640)
        self.assertEqual(real_launcher.read_text(), DEB)
        self.assertEqual(real_js.read_text(), "")


class RemoveRealInput(unittest.TestCase):
    text = (SCRIPTS / "remove-real-input.sh").read_text()

    def test_takes_access_away_before_the_trigger(self):
        self.assertIn('setfacl -b "$DEV"', self.text)
        self.assertLess(self.text.index('setfacl -b "$DEV"'), self.text.index("udevadm trigger"))

    def test_copes_with_missing_setfacl_and_device(self):
        self.assertIn("command -v setfacl", self.text)
        self.assertIn('-e $DEV', self.text)

    def test_says_whether_access_is_gone(self):
        self.assertIn("Access is NOT gone", self.text)
        self.assertNotIn("may persist", self.text)


if __name__ == "__main__":
    unittest.main()
