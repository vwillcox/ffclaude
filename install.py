#!/usr/bin/env python3
"""
Install (or uninstall) ffclaude for the current user, on Linux, macOS or Windows.

    python3 install.py              # Linux / macOS
    py install.py                   # Windows
    python3 install.py --uninstall  # undo everything below (the add-on itself is removed in about:addons)
    python3 install.py --package-only  # just build dist/ffclaude.xpi
    python3 install.py --diagnose      # print a report to paste into a bug report (changes nothing)

What it does:
  1. packages the extension as dist/ffclaude.xpi
  2. registers the native-messaging host "ffclaude_bridge" with Firefox-based browsers
     (Linux: ~/.mozilla/native-messaging-hosts, plus ~/.librewolf and ~/.waterfox if present; macOS: ~/Library/Application Support/Mozilla/
     NativeMessagingHosts, Windows: the HKCU\\Software\\Mozilla\\NativeMessagingHosts registry key)
  3. records where your `claude` CLI is, for the sidebar chat
  4. registers the browser tools with Claude Code (MCP server "zen-browser", user scope)

Running it again is safe: everything is overwritten in place. Nothing needs administrator rights.
"""
import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import zipfile

if sys.version_info < (3, 9):
    sys.exit("ffclaude needs Python 3.9 or newer (this is %s)." % sys.version.split()[0])

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(ROOT, "native-host"))
sys.dont_write_bytecode = True  # no __pycache__ next to the bridge
import ffclaude_bridge as bridge  # noqa: E402  (shares its folder and claude-discovery logic)

WINDOWS = bridge.WINDOWS
MACOS = sys.platform == "darwin"
HOST_NAME = "ffclaude_bridge"
EXT_ID = "ffclaude@ffclaude.local"
MCP_NAME = os.environ.get("FFCLAUDE_MCP_NAME", "zen-browser")
EXT_DIR = os.path.join(ROOT, "extension")
XPI = os.path.join(ROOT, "dist", "ffclaude.xpi")
BRIDGE = bridge.SCRIPT_PATH
LAUNCHER = os.path.join(ROOT, "native-host", "ffclaude-host.bat" if WINDOWS else "ffclaude-host")
REG_KEY = r"Software\Mozilla\NativeMessagingHosts" + "\\" + HOST_NAME

COLOR = sys.stdout.isatty() and not WINDOWS


def say(msg):
    print(("\033[1;33m==>\033[0m " if COLOR else "==> ") + msg)


def ok(msg):
    print(("    \033[32m✓\033[0m " if COLOR else "    ok  ") + msg)


def warn(msg):
    print(("    \033[31m!\033[0m " if COLOR else "    !   ") + msg)


# --------------------------------------------------------------------------- where browsers look

def manifest_dirs(for_install):
    """Folders that hold native-messaging manifests (Linux and macOS). On install, only folders for
    browsers that look present; on uninstall, every folder we might ever have written to."""
    home = os.path.expanduser("~")
    if MACOS:
        support = os.path.join(home, "Library", "Application Support")
        dirs = [os.path.join(support, "Mozilla", "NativeMessagingHosts")]
        for vendor in ("LibreWolf", "zen"):
            if not for_install or os.path.isdir(os.path.join(support, vendor)):
                dirs.append(os.path.join(support, vendor, "NativeMessagingHosts"))
        return dirs
    # Linux and the BSDs. Checked (2026-12) with Firefox 161, Developer Edition 162, Zen 1.25, Floorp 12.21,
    # LibreWolf 161 and Waterfox 153, including fresh installs that keep their profile under ~/.config:
    # * every one of them reads ~/.mozilla/native-messaging-hosts, and creating ~/.mozilla moves nobody's profile;
    # * LibreWolf and Waterfox read ~/.librewolf or ~/.waterfox first when that has a native-messaging-hosts
    #   folder; creating one there is safe too;
    # * none reads $XDG_CONFIG_HOME/mozilla, but a later Firefox might, so write there too if it exists;
    # * never create ~/.zen or ~/.floorp: Zen and Floorp then leave a ~/.config profile for a new, empty one.
    #   They read ~/.mozilla anyway; those folders are only listed so uninstall can clean up older installs.
    dirs = [os.path.join(home, ".mozilla", "native-messaging-hosts")]
    xdg_moz = os.path.join(bridge._xdg_home("XDG_CONFIG_HOME", ".config"), "mozilla")
    if not for_install or os.path.isdir(xdg_moz):
        dirs.append(os.path.join(xdg_moz, "native-messaging-hosts"))
    for own in (".librewolf", ".waterfox"):
        if not for_install or os.path.isdir(os.path.join(home, own)):
            dirs.append(os.path.join(home, own, "native-messaging-hosts"))
    if not for_install:
        dirs += [os.path.join(home, old, "native-messaging-hosts") for old in (".zen", ".floorp")]
    return dirs


def windows_manifest_path():
    return os.path.join(os.path.dirname(bridge.cache_dir()), HOST_NAME + ".json")


def sandboxed_browsers():
    """Flatpak / Snap browsers can't start programs outside their sandbox the usual way."""
    if WINDOWS or MACOS:
        return []
    home = os.path.expanduser("~")
    found = []
    for app in ("app.zen_browser.zen", "org.mozilla.firefox", "io.gitlab.librewolf-community"):
        if os.path.isdir(os.path.join(home, ".var", "app", app)):
            found.append("Flatpak " + app)
    if os.path.exists("/snap/bin/firefox"):
        found.append("Snap firefox")
    return found


# --------------------------------------------------------------------------- steps

def package_extension():
    say("Packaging the extension")
    os.makedirs(os.path.dirname(XPI), exist_ok=True)
    with zipfile.ZipFile(XPI, "w", zipfile.ZIP_DEFLATED) as z:
        for base, dirs, files in os.walk(EXT_DIR):
            dirs.sort()
            for name in sorted(files):
                if name.startswith(".") or name.endswith("~"):
                    continue
                path = os.path.join(base, name)
                z.write(path, os.path.relpath(path, EXT_DIR).replace(os.sep, "/"))
    ok(os.path.relpath(XPI, ROOT))


def write_launcher():
    # A tiny launcher pins this Python, so the browser's PATH doesn't matter.
    if WINDOWS:
        esc = lambda p: p.replace("%", "%%")  # noqa: E731
        text = '@echo off\r\n"%s" -u "%s" %%*\r\n' % (esc(sys.executable), esc(BRIDGE))
    else:
        import shlex
        text = "#!/bin/sh\nexec %s %s \"$@\"\n" % (shlex.quote(sys.executable), shlex.quote(BRIDGE))
    with open(LAUNCHER, "w", newline="") as f:
        f.write(text)
    if not WINDOWS:
        os.chmod(LAUNCHER, 0o755)
        os.chmod(BRIDGE, 0o755)


def register_host():
    say("Registering the native-messaging host")
    write_launcher()
    manifest = json.dumps({
        "name": HOST_NAME,
        "description": "ffclaude bridge between the browser extension and Claude Code",
        "path": LAUNCHER,
        "type": "stdio",
        "allowed_extensions": [EXT_ID],
    }, indent=2) + "\n"
    if WINDOWS:
        import winreg
        path = windows_manifest_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(manifest)
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, REG_KEY) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, path)
        ok(path)
        ok("HKEY_CURRENT_USER\\" + REG_KEY)
    else:
        for d in manifest_dirs(for_install=True):
            os.makedirs(d, exist_ok=True)
            with open(os.path.join(d, HOST_NAME + ".json"), "w") as f:
                f.write(manifest)
            ok(os.path.join(d, HOST_NAME + ".json"))
    for name in sandboxed_browsers():
        warn("%s found: sandboxed browsers can't start the bridge without extra steps; see "
             "\"Flatpak and Snap browsers\" in README.md." % name)


def find_claude():
    env = dict(os.environ)
    for candidate in bridge._claude_candidates(env):
        if candidate and os.path.isfile(candidate):
            return candidate, bridge.claude_command(candidate, env)
    return None, None


def save_config(claude):
    say("Saving the location of your claude CLI")
    path = bridge.config_paths()[0]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    cfg = {}
    try:
        with open(path) as f:
            cfg = json.load(f)
    except (OSError, ValueError):
        pass
    if not isinstance(cfg, dict):
        cfg = {}
    if claude:
        cfg["claude_path"] = claude
    cfg["path"] = os.environ.get("PATH", "")  # browsers started from a desktop often get a shorter PATH
    with open(path, "w") as f:
        json.dump(cfg, f, indent=2)
    if claude:
        ok("claude: " + claude)
    else:
        warn("claude CLI not found. The sidebar chat needs Claude Code (https://claude.com/claude-code); "
             "re-run this installer after installing it.")
    ok(path)


def run_claude(command, *args):
    return subprocess.run(command + list(args), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode


def register_mcp(command):
    say('Registering the browser tools with Claude Code (MCP server "%s")' % MCP_NAME)
    if not command:
        warn("Skipped (no usable claude CLI).")
        return
    run_claude(command, "mcp", "remove", MCP_NAME, "-s", "user")
    if run_claude(command, "mcp", "add", "--scope", "user", MCP_NAME, "--", sys.executable, BRIDGE, "mcp") == 0:
        ok("Added. Tools appear in Claude Code as mcp__%s__navigate, mcp__%s__computer, ..." % (MCP_NAME, MCP_NAME))
    else:
        warn("claude mcp add failed; add it by hand:\n      claude mcp add --scope user %s -- \"%s\" \"%s\" mcp"
             % (MCP_NAME, sys.executable, BRIDGE))


def install(args):
    package_extension()
    register_host()
    claude, command = find_claude()
    if claude and command is None:
        warn("%s is a .cmd script that ffclaude can't start safely; install the native Claude Code "
             "build (claude.exe) for the sidebar chat." % claude)
    save_config(claude)
    if args.no_mcp:
        say("Skipping Claude Code registration (--no-mcp)")
    else:
        register_mcp(command)
    xpi = os.path.relpath(XPI, ROOT)
    print("""
Next steps
  1. Install the add-on, signed by Mozilla: download ffclaude-<version>.xpi from
       https://github.com/vwillcox/ffclaude/releases/latest
     and open it in your browser (or about:addons -> gear icon -> Install Add-on From File...).
     It works in regular Firefox, Zen and the other Firefox-based browsers, and updates itself.
     (Your own unsigned build is %s: set xpinstall.signatures.required = false in about:config
     first. Regular Firefox ignores that setting; load it from about:debugging there.)
  2. Restart Claude Code sessions (or run /mcp) so they pick up the "%s" tools.
  3. Open the sidebar with the toolbar button or %s.
""" % (xpi, MCP_NAME, "Ctrl+Option+C" if MACOS else "Ctrl+Alt+C"))


def uninstall(args):
    say("Removing the native-messaging host")
    if WINDOWS:
        import winreg
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, REG_KEY)
            ok("removed HKEY_CURRENT_USER\\" + REG_KEY)
        except OSError:
            pass
        paths = [windows_manifest_path()]
    else:
        paths = [os.path.join(d, HOST_NAME + ".json") for d in manifest_dirs(for_install=False)]
    for path in paths + [LAUNCHER]:
        if os.path.isfile(path):
            os.remove(path)
            ok("removed " + path)
    if not args.no_mcp:
        _claude, command = find_claude()
        if command and run_claude(command, "mcp", "get", MCP_NAME) == 0:
            if run_claude(command, "mcp", "remove", MCP_NAME, "-s", "user") == 0:
                ok("removed Claude Code MCP server " + MCP_NAME)
    print("\nLeft in place: %s (settings) and %s (logs, saved screenshots)."
          % (os.path.dirname(bridge.config_paths()[0]), bridge.cache_dir()))
    print("Remove the add-on itself in about:addons.")


# --------------------------------------------------------------------------- diagnostics

BROWSER_COMMANDS = ("zen", "zen-browser", "firefox", "firefox-developer-edition", "firefox-esr", "firefox-nightly",
                    "librewolf", "floorp", "waterfox")
MAC_APPS = ("Zen", "Zen Browser", "Firefox", "Firefox Developer Edition", "Firefox Nightly", "LibreWolf", "Floorp",
            "Waterfox")
WINDOWS_APPS = (r"Zen Browser\zen.exe", r"Mozilla Firefox\firefox.exe", r"Firefox Developer Edition\firefox.exe",
                r"Firefox Nightly\firefox.exe", r"LibreWolf\librewolf.exe", r"Ablaze Floorp\floorp.exe",
                r"Waterfox\waterfox.exe")


def _browser_version(path):
    """Name and version from the application.ini beside a browser binary, or inside a macOS .app.
    Distro packages often install a small shell script that execs the real binary: follow that too."""
    real = os.path.realpath(path)
    places = [real if os.path.isdir(real) else os.path.dirname(real)]
    try:
        if os.path.isfile(real) and os.path.getsize(real) < 4096:
            with open(real, encoding="utf-8") as f:
                script = f.read()
            places += [os.path.dirname(os.path.realpath(w)) for w in re.findall(r"(/[^\s\"';]+)", script)
                       if os.path.isfile(w)]
    except (OSError, UnicodeDecodeError):
        pass
    for here in places:
        for ini in (os.path.join(here, "application.ini"), os.path.join(here, "Contents", "Resources", "application.ini")):
            try:
                with open(ini, encoding="utf-8", errors="replace") as f:
                    fields = dict(line.strip().split("=", 1) for line in f if "=" in line)
            except OSError:
                continue
            return "%s %s" % (fields.get("Name", "?"), fields.get("Version", "?"))
    return "version unknown"


def _browsers():
    found = {}
    for name in BROWSER_COMMANDS:
        path = shutil.which(name)
        if path:
            found[os.path.realpath(path)] = path
    if MACOS:
        for root in ("/Applications", os.path.expanduser("~/Applications")):
            for app in MAC_APPS:
                path = os.path.join(root, app + ".app")
                if os.path.isdir(path):
                    found[path] = path
    if WINDOWS:
        for var in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
            base = os.environ.get(var)
            for app in WINDOWS_APPS if base else ():
                for path in (os.path.join(base, app), os.path.join(base, "Programs", app)):
                    if os.path.isfile(path):
                        found[path] = path
    return ["%s (%s)" % (path, _browser_version(path)) for path in found.values()]


def _os_summary():
    if MACOS:
        return "macOS %s %s" % (platform.mac_ver()[0], platform.machine())
    if WINDOWS:
        return "%s %s" % (platform.platform(), platform.machine())
    distro = ""
    try:
        with open("/etc/os-release", encoding="utf-8") as f:
            fields = dict(line.rstrip("\n").split("=", 1) for line in f if "=" in line)
        distro = fields.get("PRETTY_NAME", fields.get("NAME", "")).strip('"')
    except OSError:
        pass
    desktop = " ".join(filter(None, (os.environ.get("XDG_CURRENT_DESKTOP"), os.environ.get("XDG_SESSION_TYPE"))))
    return " · ".join(filter(None, ("%s %s %s" % (platform.system(), platform.release(), platform.machine()),
                                    distro, desktop)))


def _command_output(command, timeout=30):
    try:
        r = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout,
                           stdin=subprocess.DEVNULL, **bridge._child_options())
        return r.returncode, r.stdout.decode("utf-8", "replace").strip()
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, str(e)


def _host_registrations():
    """(where, manifest path or None, note) for each place the browsers look for ffclaude_bridge."""
    rows = []
    if WINDOWS:
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, REG_KEY) as key:
                manifest = winreg.QueryValueEx(key, "")[0]
        except OSError:
            manifest = None
        rows.append(("HKEY_CURRENT_USER\\" + REG_KEY, manifest, "" if manifest else "not registered (run install.py)"))
    else:
        for d in manifest_dirs(for_install=False):
            path = os.path.join(d, HOST_NAME + ".json")
            rows.append((d, path if os.path.isfile(path) else None, "" if os.path.isfile(path) else "-"))
    out = []
    for where, manifest, note in rows:
        if manifest:
            try:
                with open(manifest, encoding="utf-8") as f:
                    m = json.load(f)
                launcher = m.get("path", "")
                problems = []
                if EXT_ID not in m.get("allowed_extensions", []):
                    problems.append("doesn't allow %s" % EXT_ID)
                if not os.path.isfile(launcher):
                    problems.append("launcher missing")
                elif not WINDOWS and not os.access(launcher, os.X_OK):
                    problems.append("launcher not executable")
                elif os.path.realpath(launcher) != os.path.realpath(LAUNCHER):
                    problems.append("launcher is from another copy of ffclaude")
                note = "ok -> %s" % launcher if not problems else "PROBLEM: %s (%s)" % (", ".join(problems), launcher)
            except (OSError, ValueError) as e:
                note = "PROBLEM: unreadable manifest (%s)" % e
        out.append((where, note))
    return out


def diagnose(_args=None):
    """Prints what a bug report needs. Changes nothing; the home folder is shown as ~."""
    home = os.path.expanduser("~")
    lines = []

    def row(label, value):
        lines.append("%-18s %s" % (label, value))

    version = bridge.VERSION
    if os.path.isdir(os.path.join(ROOT, ".git")):
        code, described = _command_output(["git", "-C", ROOT, "describe", "--tags", "--always", "--dirty"])
        if code == 0:
            version += " (git %s)" % described
    row("ffclaude", version)
    row("OS", _os_summary())
    row("Python", "%s (%s)" % (platform.python_version(), sys.executable))
    browsers = _browsers()
    row("Browsers found", browsers[0] if browsers else "none on PATH (that's fine if you start yours another way)")
    for b in browsers[1:]:
        row("", b)
    sandboxed = sandboxed_browsers()
    if sandboxed:
        row("Sandboxed", ", ".join(sandboxed) + " (Flatpak/Snap browsers can't start the native host)")
    for where, note in _host_registrations():
        row("Native host", "%s: %s" % (where, note))
    claude, command = find_claude()
    if not claude:
        row("Claude Code", "claude CLI not found")
    elif command is None:
        row("Claude Code", "%s (a .cmd script ffclaude can't start; install the native build)" % claude)
    else:
        code, out = _command_output(command + ["--version"])
        row("Claude Code", "%s (%s)" % (out.splitlines()[0] if code == 0 and out else "version check failed", claude))
        code, _out = _command_output(command + ["mcp", "get", MCP_NAME])
        row("MCP server", '"%s" %s' % (MCP_NAME, "registered" if code == 0 else "NOT registered (re-run install.py)"))
    cfg, cfg_path = bridge.load_config()
    if cfg_path:
        row("Config", "%s (claude_path %s, PATH %s)" % (cfg_path, "set" if cfg.get("claude_path") else "not set",
                                                         "saved" if cfg.get("path") else "not saved"))
    else:
        row("Config", "none yet (install.py writes it)")
    endpoints = bridge.live_socket_candidates()
    live = [p for p in endpoints if bridge._socket_accepts(p)]
    row("Bridge", "%s link, %d browser(s) connected right now%s" % (
        "TCP" if bridge.use_tcp() else "Unix socket", len(live),
        "" if live else " (open the browser with the add-on enabled, then run this again)"))
    row("Runtime folder", bridge.socket_dir())
    flags = sorted(k for k in os.environ if k.startswith("FFCLAUDE_"))
    if flags:
        row("FFCLAUDE_* set", ", ".join(flags))
    log_file = os.path.join(bridge.cache_dir(), "bridge.log")
    row("Log file", log_file + ("" if os.path.isfile(log_file) else " (not created yet)"))

    report = "\n".join(lines)
    if len(home) > 1:
        report = report.replace(home, "~")
    print("ffclaude diagnostics: paste everything below into the bug report.\n")
    print(report)
    print("\nThe log file isn't included because it can name pages you visited. If the issue form asks for log "
          "lines, copy only the relevant ones and check them first.")


def main():
    ap = argparse.ArgumentParser(description="Install or uninstall ffclaude for the current user.")
    ap.add_argument("--uninstall", action="store_true", help="remove what the installer set up")
    ap.add_argument("--no-mcp", action="store_true", help="don't register (or unregister) the Claude Code MCP server")
    ap.add_argument("--package-only", action="store_true", help="only build dist/ffclaude.xpi; install nothing")
    ap.add_argument("--diagnose", action="store_true",
                    help="print a report for bug reports (versions, registration, connection); changes nothing")
    args = ap.parse_args()
    if args.diagnose:
        return diagnose(args)
    if args.package_only:
        return package_extension()
    (uninstall if args.uninstall else install)(args)


if __name__ == "__main__":
    main()
