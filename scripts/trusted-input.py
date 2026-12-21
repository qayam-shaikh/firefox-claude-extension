"""Add or remove --remote-debugging-port in this user's Firefox launcher."""
import configparser
import hashlib
import os
import re
import sys
from pathlib import Path

NAMES = ("firefox.desktop", "firefox-esr.desktop", "firefox_firefox.desktop")
# "# firefox-claude: port=N created=<sha256 of the file we wrote, or ->"
MARK = re.compile(r"^# firefox-claude: port=(\d+) created=([0-9a-f]{64}|-)\n", re.M)
# The Firefox program in an Exec line. The flag goes right after it, because
# options such as --new-window take the next argument as their value.
PROGRAM = re.compile(r'^(Exec=(?:.*?[ /"=])??firefox(?:-esr|-bin)?"?)(?=[ \n]|$)')
PREF = 'user_pref("remote.prefs.recommended", false); // firefox-claude\n'

home = Path(os.environ["HOME"])
data_home = Path(os.environ.get("XDG_DATA_HOME") or home / ".local/share")
user_apps = data_home / "applications"
PROFILE_ROOTS = (".mozilla/firefox", ".config/mozilla/firefox", "snap/firefox/common/.mozilla/firefox")


def system_launchers():
    dirs = (os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":")
    dirs.append("/var/lib/snapd/desktop")
    found = {}
    for d in filter(None, dirs):
        for name in NAMES:
            path = Path(d) / "applications" / name
            if Path(d).resolve() != data_home.resolve() and path.is_file():
                found.setdefault(name, path)
    return found


def profiles():
    """The default profile(s), i.e. the ones a launcher opens."""
    out = []
    for root in (home / r for r in PROFILE_ROOTS):
        paths = []
        for ini, key in (("installs.ini", None), ("profiles.ini", "Default")):
            cfg = configparser.RawConfigParser()
            try:
                cfg.read(root / ini, encoding="utf-8")
            except configparser.Error:
                continue
            for section in cfg.sections():
                if key is None and cfg.has_option(section, "Default"):
                    paths.append(cfg.get(section, "Default"))
                elif key and section.startswith("Profile") and cfg.get(section, "Default", fallback="") == "1":
                    paths.append(cfg.get(section, "Path", fallback=""))
            if paths:
                break
        out += [p for p in dict.fromkeys(root / x for x in paths if x) if p.is_dir()]
    return out


def enable_launcher(name, system, port):
    target = user_apps / name
    created = not target.exists()
    text = (system if created else target).read_text(encoding="utf-8")
    if MARK.search(text):
        print(f"Already enabled: {target}")
        return True
    if "--remote-debugging-port" in text:
        print(f"Not changed, it already has a --remote-debugging-port of its own: {target if not created else system}")
        return False
    flag = f" --remote-debugging-port={port}"
    lines = text.splitlines(keepends=True)
    changed = 0
    for i, line in enumerate(lines):
        if line.startswith("Exec="):
            lines[i], n = PROGRAM.subn(lambda m: m.group(1) + flag, line)
            changed += n
    if not changed:
        print(f"Not changed, no Firefox Exec line recognised in {target if not created else system}")
        return False
    body = "".join(lines)
    digest = hashlib.sha256(body.encode()).hexdigest() if created else "-"
    user_apps.mkdir(parents=True, exist_ok=True)
    target.write_text(f"# firefox-claude: port={port} created={digest}\n{body}", encoding="utf-8")
    print(f"{'Created' if created else 'Changed'} {target} ({changed} Exec lines)")
    return True


def disable_launcher(target):
    text = target.read_text(encoding="utf-8")
    mark = MARK.search(text)
    if not mark:
        return
    port, digest = mark.groups()
    body = text[:mark.start()] + text[mark.end():]
    if digest != "-" and hashlib.sha256(body.encode()).hexdigest() == digest:
        target.unlink()
        print(f"Removed {target}")
        return
    body = re.sub(rf"(?m)^(Exec=.*?) --remote-debugging-port={port}(?=\s|$)", r"\1", body)
    target.write_text(body, encoding="utf-8")
    print(f"Removed the flag from {target} (the rest of the file is kept)")


def set_pref(profile):
    path = profile / "user.js"
    text = path.read_text(encoding="utf-8") if path.exists() else ""
    if "remote.prefs.recommended" in text:
        if PREF not in text:
            print(f"Left alone: {path} already sets remote.prefs.recommended. It must be false, see below.")
        return
    if text and not text.endswith("\n"):
        text += "\n"
    path.write_text(text + PREF, encoding="utf-8")
    print(f"Set remote.prefs.recommended=false in {path}")


def unset_pref(profile):
    path = profile / "user.js"
    if not path.exists():
        return
    text = path.read_text(encoding="utf-8")
    if PREF not in text:
        return
    rest = text.replace(PREF, "")
    if rest:
        path.write_text(rest, encoding="utf-8")
    else:
        path.unlink()
    print(f"Removed the firefox-claude line from {path}")


def enable(port):
    launchers = system_launchers()
    if not launchers:
        sys.exit("No system Firefox launcher (firefox.desktop) found. Nothing changed.")
    found = profiles()
    if not found:
        sys.exit("No default Firefox profile found. Start Firefox once, then run this again. Nothing changed.")
    # Without this pref Firefox treats the profile as a test machine: Safe
    # Browsing, updates, password saving and more get switched off.
    for profile in found:
        set_pref(profile)
    results = [enable_launcher(name, path, port) for name, path in launchers.items()]
    if not any(results):
        sys.exit("Trusted input was NOT enabled.")
    print(f"""
Now quit Firefox completely and start it from the app menu or dock.
While it runs this way:
 - ANY program on this computer can control Firefox through 127.0.0.1:{port}, with no password.
 - Websites can see navigator.webdriver = true and may treat you as a bot.
 - The address bar turns striped red with a robot icon.
 - Firefox will not start if something else already uses port {port}.
Check that about:config shows remote.prefs.recommended = false.
Undo: scripts/disable-trusted-input.sh, then restart Firefox.""")


def disable():
    for name in NAMES:
        if (user_apps / name).is_file():
            disable_launcher(user_apps / name)
    for root in (home / r for r in PROFILE_ROOTS):
        for user_js in root.glob("*/user.js"):
            unset_pref(user_js.parent)
    print("Trusted input disabled. Quit Firefox completely and start it again.")


if __name__ == "__main__":
    if sys.argv[1:2] == ["enable"]:
        if not (sys.argv[2].isdigit() and 1024 <= int(sys.argv[2]) <= 65535):
            sys.exit("The port must be a number from 1024 to 65535.")
        enable(int(sys.argv[2]))
    else:
        disable()
