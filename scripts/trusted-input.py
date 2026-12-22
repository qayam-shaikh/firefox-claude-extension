"""Add or remove --remote-debugging-port in this user's Firefox launcher."""
import configparser
import hashlib
import os
import re
import stat
import sys
import tempfile
from pathlib import Path

NAMES = ("firefox.desktop", "firefox-esr.desktop", "firefox_firefox.desktop")
# "# firefox-claude: port=N created=<sha256 of the file we wrote, or ->"
MARK = re.compile(r"^# firefox-claude: port=(\d+) created=([0-9a-f]{64}|-)\r?\n", re.M)
# A word of an Exec line, quoted or not: a quoted path may contain spaces.
WORD = re.compile(r'"(?:\\.|[^"\\\n])*"|[^\s"]+')
PROGRAMS = ("firefox", "firefox-esr", "firefox-bin")
PREF = 'user_pref("remote.prefs.recommended", false); // firefox-claude\n'
OUR_PREF = re.compile(r"^" + re.escape(PREF.rstrip("\n")) + r"\r?\n?", re.M)
# Strings are matched too, so that "//" or "/*" inside one is not taken as a comment.
COMMENT = re.compile(r""""(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(/\*.*?\*/|(?://|\#)[^\n]*)""", re.S)
RECOMMENDED = re.compile(r"""user_pref\(\s*["']remote\.prefs\.recommended["']\s*,\s*(true|false)\s*\)""")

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


def read(path):
    # Line ends and bytes that are not UTF-8 must come back out unchanged.
    with open(path, encoding="utf-8", errors="surrogateescape", newline="") as f:
        return f.read()


def write(path, text):
    """Replace the file in one step, so that it is never left half written."""
    real = path.resolve()  # write through a symlink, do not replace it
    if real.exists():
        mode = stat.S_IMODE(real.stat().st_mode)
    else:
        mask = os.umask(0)
        os.umask(mask)
        mode = 0o666 & ~mask
    handle, temp = tempfile.mkstemp(dir=real.parent, prefix=f".{real.name}.", suffix=".tmp")
    try:
        with open(handle, "w", encoding="utf-8", errors="surrogateescape", newline="") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(temp, mode)
        os.replace(temp, real)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def checksum(text):
    return hashlib.sha256(text.encode("utf-8", "surrogateescape")).hexdigest()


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


def add_flag(line, port):
    """Put the flag right after the Firefox program, because options such as
    --new-window take the next argument as their value."""
    if not line.startswith("Exec="):
        return line, 0
    for word in WORD.finditer(line, len("Exec=")):
        if word.group().strip('"').rsplit("/", 1)[-1] in PROGRAMS:
            end = word.end()
            return f"{line[:end]} --remote-debugging-port={port}{line[end:]}", 1
    return line, 0


def flag_of(port):
    return re.compile(rf"(?m)^(Exec=.*?) --remote-debugging-port={port}(?=\s|$)")


def has_port_flag(text):
    return re.search(r"(?m)^Exec=.*--remote-debugging-port", text) is not None


def enable_launcher(name, system, port):
    target = user_apps / name
    if target.is_symlink() and not target.exists():
        print(f"Not changed, it is a link to a file that does not exist: {target}")
        return False
    created = not target.exists()
    source = system if created else target
    text = read(source)
    mark = MARK.search(text)
    if mark:
        return change_port(target, text, mark, port)
    if has_port_flag(text):
        print(f"Not changed, it already has a --remote-debugging-port of its own: {source}")
        return False
    lines = [add_flag(line, port) for line in text.splitlines(keepends=True)]
    changed = sum(n for _, n in lines)
    if not changed:
        print(f"Not changed, no Firefox Exec line recognised in {source}")
        return False
    body = "".join(line for line, _ in lines)
    user_apps.mkdir(parents=True, exist_ok=True)
    write(target, f"# firefox-claude: port={port} created={checksum(body) if created else '-'}\n{body}")
    print(f"{'Created' if created else 'Changed'} {target} ({changed} Exec lines)")
    return True


def change_port(target, text, mark, port):
    """A launcher we marked earlier: make its flag name the port asked for."""
    old, digest = int(mark.group(1)), mark.group(2)
    body = text[:mark.start()] + text[mark.end():]
    ours = flag_of(old)
    if has_port_flag(ours.sub(r"\1", body)):
        print(f"Not changed, it now has a --remote-debugging-port of its own: {target}")
        return False
    if ours.search(body):
        if old == port:
            print(f"Already enabled: {target}")
            return True
        new = ours.sub(rf"\1 --remote-debugging-port={port}", body)
    else:  # the flag was taken out by hand
        new = "".join(add_flag(line, port)[0] for line in body.splitlines(keepends=True))
        if new == body:
            print(f"Not changed, no Firefox Exec line recognised in {target}")
            return False
    # Only a file nobody else has edited still counts as ours to remove.
    if digest != "-" and checksum(body) == digest:
        digest = checksum(new)
    header = f"# firefox-claude: port={port} created={digest}\n"
    write(target, new[:mark.start()] + header + new[mark.start():])
    print(f"Changed the port to {port} in {target}")
    return True


def disable_launcher(target):
    """Take out what we added. Returns True if the file was changed."""
    text = read(target)
    mark = MARK.search(text)
    if not mark:
        return False
    port, digest = mark.groups()
    body = text[:mark.start()] + text[mark.end():]
    if digest != "-" and checksum(body) == digest:
        target.unlink()
        print(f"Removed {target}")
        return True
    body, removed = flag_of(port).subn(r"\1", body)
    write(target, body)
    if removed:
        print(f"Removed the flag from {target} (the rest of the file is kept)")
    else:
        print(f"Removed the firefox-claude mark from {target} (our flag was no longer in it)")
    return True


def recommended(text):
    """What user.js sets remote.prefs.recommended to: "true", "false" or None."""
    code = COMMENT.sub(lambda m: " " if m.group(1) else m.group(), text)
    values = RECOMMENDED.findall(code)
    return values[-1] if values else None  # Firefox keeps the last one


def set_pref(profile):
    """Returns (added our line, user.js insists on true)."""
    path = profile / "user.js"
    text = read(path) if path.exists() else ""
    value = recommended(text)
    if value == "true":
        print(f"Left alone: {path} already sets remote.prefs.recommended to true. It must be false, see below.")
        return False, True
    if value == "false":
        if not OUR_PREF.search(text):
            print(f"Left alone: remote.prefs.recommended is already false in {path}")
        return False, False
    if text and not text.endswith("\n"):
        text += "\n"
    write(path, text + PREF)
    print(f"Set remote.prefs.recommended=false in {path}")
    return True, False


def unset_pref(profile):
    """Returns True if our line was there."""
    path = profile / "user.js"
    if not path.exists():
        return False
    text = read(path)
    rest, found = OUR_PREF.subn("", text)
    if not found:
        return False
    if rest or path.is_symlink():
        write(path, rest)
    else:
        path.unlink()
    print(f"Removed the firefox-claude line from {path}")
    return True


def marked_launchers():
    return [n for n in NAMES if (user_apps / n).is_file() and MARK.search(read(user_apps / n))]


def enable(port):
    launchers = system_launchers()
    # Ones we changed before follow the new port even if their Firefox is gone.
    for name in marked_launchers():
        launchers.setdefault(name, None)
    if not launchers:
        sys.exit("No system Firefox launcher (firefox.desktop) found. Nothing changed.")
    found = profiles()
    if not found:
        sys.exit("No default Firefox profile found. Start Firefox once, then run this again. Nothing changed.")
    # Without this pref Firefox treats the profile as a test machine: Safe
    # Browsing, updates, password saving and more get switched off.
    prefs = {profile: set_pref(profile) for profile in found}
    results = {name: enable_launcher(name, path, port) for name, path in launchers.items()}
    if not any(results.values()):
        for profile, (added, _) in prefs.items():
            if added:
                unset_pref(profile)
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
    skipped = [name for name, done in results.items() if not done]
    if skipped:
        print(f"Not set to port {port} by this script (see above): {', '.join(skipped)}")
    for profile, (_, true) in prefs.items():
        if true:
            print(f"WARNING: {profile / 'user.js'} sets remote.prefs.recommended to true. "
                  "Change it to false, or run the undo script.")


def every_profile():
    """All profiles that may hold our line, also ones outside the usual folders."""
    out = list(profiles())
    for root in (home / r for r in PROFILE_ROOTS):
        out += [user_js.parent for user_js in root.glob("*/user.js")]
        cfg = configparser.RawConfigParser()
        try:
            cfg.read(root / "profiles.ini", encoding="utf-8")
        except configparser.Error:
            continue
        out += [root / cfg.get(s, "Path") for s in cfg.sections() if cfg.has_option(s, "Path")]
    return list(dict.fromkeys(out))


def disable():
    changed, left = False, []
    for name in NAMES:
        target = user_apps / name
        if target.is_file():
            changed |= disable_launcher(target)
            if target.is_file() and has_port_flag(read(target)):
                left.append(str(target))
    for profile in every_profile():
        changed |= unset_pref(profile)
    if left:
        print("Still on: this launcher still has a --remote-debugging-port that was not added by this "
              f"script (or its mark is gone). Remove it by hand: {', '.join(left)}")
    elif changed:
        print("Trusted input disabled. Quit Firefox completely and start it again.")
    else:
        print("Nothing to undo: trusted input was not enabled by this script. "
              "If Firefox still runs with it, quit Firefox completely.")


if __name__ == "__main__":
    if sys.argv[1:2] == ["enable"]:
        if not (sys.argv[2].isdigit() and 1024 <= int(sys.argv[2]) <= 65535):
            sys.exit("The port must be a number from 1024 to 65535.")
        enable(int(sys.argv[2]))
    else:
        disable()
