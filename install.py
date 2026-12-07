#!/usr/bin/env python3
"""
Install (or uninstall) ffclaude for the current user, on Linux, macOS or Windows.

    python3 install.py              # Linux / macOS
    py install.py                   # Windows
    python3 install.py --uninstall  # undo everything below (the add-on itself is removed in about:addons)
    python3 install.py --package-only  # just build dist/ffclaude.xpi

What it does:
  1. packages the extension as dist/ffclaude.xpi
  2. registers the native-messaging host "ffclaude_bridge" with Firefox-based browsers
     (Linux: ~/.mozilla/native-messaging-hosts, macOS: ~/Library/Application Support/Mozilla/
     NativeMessagingHosts, Windows: the HKCU\\Software\\Mozilla\\NativeMessagingHosts registry key)
  3. records where your `claude` CLI is, for the sidebar chat
  4. registers the browser tools with Claude Code (MCP server "zen-browser", user scope)

Running it again is safe: everything is overwritten in place. Nothing needs administrator rights.
"""
import argparse
import json
import os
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
    # Linux and the BSDs. Firefox and Zen read ~/.mozilla, or $XDG_CONFIG_HOME/mozilla when there is
    # no ~/.mozilla. Don't create ~/.mozilla on an XDG-only system: Firefox would then look for its
    # profiles there.
    xdg_moz = os.path.join(bridge._xdg_home("XDG_CONFIG_HOME", ".config"), "mozilla")
    dot_moz = os.path.join(home, ".mozilla")
    dirs = []
    if not for_install or os.path.isdir(dot_moz):
        dirs.append(os.path.join(dot_moz, "native-messaging-hosts"))
    if not for_install or os.path.isdir(xdg_moz):
        dirs.append(os.path.join(xdg_moz, "native-messaging-hosts"))
    if not dirs:
        dirs.append(os.path.join(dot_moz, "native-messaging-hosts"))
    for other in (".librewolf", ".floorp", ".zen"):
        if not for_install or os.path.isdir(os.path.join(home, other)):
            dirs.append(os.path.join(home, other, "native-messaging-hosts"))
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
  1. Let the browser install unsigned add-ons: open about:config and set
     xpinstall.signatures.required = false   (Zen, Firefox Developer Edition/Nightly/ESR, LibreWolf)
  2. Install the add-on: about:addons -> gear icon -> Install Add-on From File... -> %s
  3. Restart Claude Code sessions (or run /mcp) so they pick up the "%s" tools.
  4. Open the sidebar with the toolbar button or %s.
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


def main():
    ap = argparse.ArgumentParser(description="Install or uninstall ffclaude for the current user.")
    ap.add_argument("--uninstall", action="store_true", help="remove what the installer set up")
    ap.add_argument("--no-mcp", action="store_true", help="don't register (or unregister) the Claude Code MCP server")
    ap.add_argument("--package-only", action="store_true", help="only build dist/ffclaude.xpi; install nothing")
    args = ap.parse_args()
    if args.package_only:
        return package_extension()
    (uninstall if args.uninstall else install)(args)


if __name__ == "__main__":
    main()
