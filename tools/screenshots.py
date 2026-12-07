#!/usr/bin/env python3
"""
Regenerate the README screenshots in docs/screenshots/ from a headless Zen.

Zen runs with a throwaway profile and a throwaway runtime folder, so your own browser and your
Claude Code sessions don't see it. The sidebar-chat shot sends one real message through your Claude
Code login (model: haiku), so this needs `claude` logged in; pass --no-chat to skip that shot.

    python3 tools/screenshots.py [--browser /path/to/zen-bin] [--no-chat] [--keep]

Linux only (it drives Zen's window through Marionette and uses ~/.mozilla for the native host).
"""
import argparse
import base64
import http.server
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
sys.dont_write_bytecode = True
import e2e  # noqa: E402  (profile, MCP client, socket wait)

OUT = os.path.join(ROOT, "docs", "screenshots")
DEMO = os.path.join(ROOT, "tools", "demo")
WIDTH, HEIGHT = 1440, 900


class Marionette:
    """Just enough of the Marionette protocol to run chrome-context scripts and take screenshots."""

    def __init__(self, port, timeout=60):
        deadline = time.time() + timeout
        while True:
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), 5)
                break
            except OSError:
                if time.time() > deadline:
                    raise
                time.sleep(0.5)
        self.sock.settimeout(120)
        self.buf = b""
        self.ids = 0
        self._recv()  # server hello
        self.cmd("WebDriver:NewSession", {"capabilities": {}})
        self.cmd("Marionette:SetContext", {"value": "chrome"})

    def _recv(self):
        while b":" not in self.buf:
            self.buf += self.sock.recv(65536)
        n, rest = self.buf.split(b":", 1)
        n = int(n)
        while len(rest) < n:
            rest += self.sock.recv(1 << 20)
        self.buf = rest[n:]
        return json.loads(rest[:n])

    def cmd(self, name, params=None):
        self.ids += 1
        body = json.dumps([0, self.ids, name, params or {}]).encode()
        self.sock.sendall(str(len(body)).encode() + b":" + body)
        while True:
            msg = self._recv()
            if msg[0] == 1 and msg[1] == self.ids:
                if msg[2]:
                    raise RuntimeError("%s: %s" % (name, msg[2].get("message")))
                return msg[3]

    def js(self, script, *args):
        return self.cmd("WebDriver:ExecuteScript", {"script": script, "args": list(args)}).get("value")

    def click(self, x, y):
        """A trusted click at chrome-window CSS pixels (reaches remote pages and the sidebar too)."""
        self.js("const u = window.windowUtils, r = window.devicePixelRatio;"
                "const sx = Math.round((window.mozInnerScreenX + arguments[0]) * r);"
                "const sy = Math.round((window.mozInnerScreenY + arguments[1]) * r);"
                "for (const msg of [u.NATIVE_MOUSE_MESSAGE_MOVE, u.NATIVE_MOUSE_MESSAGE_BUTTON_DOWN, u.NATIVE_MOUSE_MESSAGE_BUTTON_UP])"
                "  u.sendNativeMouseEvent(sx, sy, msg, 0, 0, document.documentElement);"
                "return true", x, y)

    def type(self, text):
        self.js("const tip = Cc['@mozilla.org/text-input-processor;1'].createInstance(Ci.nsITextInputProcessor);"
                "tip.beginInputTransactionForTests(window); tip.commitCompositionWith(arguments[0]); return true", text)

    def key(self, key, code, key_code):
        self.js("const tip = Cc['@mozilla.org/text-input-processor;1'].createInstance(Ci.nsITextInputProcessor);"
                "tip.beginInputTransactionForTests(window);"
                "const e = new KeyboardEvent('', {key: arguments[0], code: arguments[1], keyCode: arguments[2]});"
                "tip.keydown(e); tip.keyup(e); return true", key, code, key_code)

    def content(self, script, *args):
        """Runs a script in the selected tab's page."""
        self.cmd("Marionette:SetContext", {"value": "content"})
        try:
            return self.js(script, *args)
        finally:
            self.cmd("Marionette:SetContext", {"value": "chrome"})

    def shot(self, name):
        data = self.cmd("WebDriver:TakeScreenshot", {"full": False})["value"]
        os.makedirs(OUT, exist_ok=True)
        path = os.path.join(OUT, name + ".png")
        with open(path, "wb") as f:
            f.write(base64.b64decode(data))
        print("  saved", os.path.relpath(path, ROOT))
        return path


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class DemoHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=DEMO, **kw)

    def log_message(self, *a):
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--browser")
    ap.add_argument("--no-chat", action="store_true")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--stop-at", type=float, nargs=2, default=[947, 853], metavar=("X", "Y"),
                    help="where the on-page Stop button is, in window pixels")
    ap.add_argument("--only-chat", action="store_true")
    ap.add_argument("--prompt-wait", type=float, default=15)
    ap.add_argument("--finish-wait", type=float, default=20)
    args = ap.parse_args()

    browser = e2e.find_browser(args.browser)
    tmp = tempfile.mkdtemp(prefix="ffclaude-shots-")
    runtime = os.path.join(tmp, "run")
    os.makedirs(runtime, mode=0o700)
    profile = e2e.build_profile(tmp)
    mport = free_port()
    with open(os.path.join(profile, "user.js"), "a") as f:
        f.write('user_pref("marionette.port", %d);\n' % mport)
        f.write('user_pref("ui.systemUsesDarkTheme", 0);\n')

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DemoHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % srv.server_address[1]

    # The real HOME (for your Claude login and the installed native-host manifest), but private
    # runtime/config/cache/data folders, so nothing else connects to this browser.
    env = dict(os.environ, XDG_RUNTIME_DIR=runtime, XDG_CONFIG_HOME=os.path.join(tmp, "config"),
               XDG_CACHE_HOME=os.path.join(tmp, "cache"), XDG_DATA_HOME=os.path.join(tmp, "data"),
               MOZ_HEADLESS="1", MOZ_HEADLESS_WIDTH=str(WIDTH), MOZ_HEADLESS_HEIGHT=str(HEIGHT),
               MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1")
    for k in [k for k in env if k.startswith("FFCLAUDE_")]:
        del env[k]
    zen = subprocess.Popen([browser, "--headless", "--no-remote", "--marionette", "--profile", profile],
                           env=env, stdout=subprocess.DEVNULL, stderr=open(os.path.join(tmp, "browser.log"), "w"),
                           start_new_session=True)
    mcp = None
    try:
        if not e2e.wait_for_socket(runtime):
            sys.exit("the extension's native host never started; is ffclaude installed (python3 install.py)?")
        m = Marionette(mport)
        mcp_env = dict(env)
        mcp = e2e.MCP(mcp_env)
        mcp.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                   "clientInfo": {"name": "screenshots", "version": "1"}})
        mcp.notify("notifications/initialized")
        run(m, mcp, base, args)
    finally:
        if mcp:
            mcp.close()
        try:
            os.killpg(zen.pid, signal.SIGTERM)
            zen.wait(timeout=10)
        except Exception:
            os.killpg(zen.pid, signal.SIGKILL)
        srv.shutdown()
        # The sidebar's claude session saved a transcript under ~/.claude/projects; it's only a demo.
        workdir = os.path.join(tmp, "data", "ffclaude", "sidebar-workdir")
        shutil.rmtree(os.path.join(os.path.expanduser("~"), ".claude", "projects",
                                   re.sub(r"[^A-Za-z0-9-]", "-", workdir)), ignore_errors=True)
        if args.keep:
            print("kept", tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


EXT_ID = "ffclaude@ffclaude.local"
SIDEBAR_ID = "ffclaude_ffclaude_local-sidebar-action"


def ref(text, pattern):
    r = e2e.ref_for(text, pattern)
    if not r:
        raise RuntimeError("no ref for %s in:\n%s" % (pattern, text))
    return r


def wait_until(fn, timeout, step=1.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if fn():
                return True
        except Exception:
            pass
        time.sleep(step)
    return False


def run(m, mcp, base, args):
    m.js("window.resizeTo(arguments[0], arguments[1]); return true", WIDTH, HEIGHT)
    time.sleep(1)
    if args.only_chat:
        return chat(m, mcp, base, args)

    print("== Claude Code (terminal) filling in a form")
    _, text, _ = mcp.call("tabs_create", url=base + "/index.html")
    tab = int(text.split()[2])
    _, outline, _ = mcp.call("read_page", tabId=tab, filter="interactive")
    mcp.call("form_input", tabId=tab, ref=ref(outline, r'textbox "Full name"'), value="Ada Lovelace")
    mcp.call("form_input", tabId=tab, ref=ref(outline, r'textbox "Email"'), value="ada@example.com")
    mcp.call("form_input", tabId=tab, ref=ref(outline, r'combobox "Room"'), value="Quiet Room")
    mcp.call("form_input", tabId=tab, ref=ref(outline, r'combobox "Day"'), value="Friday")
    mcp.call("form_input", tabId=tab, ref=ref(outline, r'combobox "Start time"'), value="14:00")
    mcp.call("computer", tabId=tab, action="left_click", ref=ref(outline, r'checkbox "I agree to the room rules"'),
             action_summary="Ticking “I agree to the room rules”")
    m.shot("claude-code")

    print("== The user presses Stop on the page")
    x, y = args.stop_at
    m.click(x, y)
    time.sleep(1.5)
    m.shot("stopped")
    m.click(x, y)  # Let Claude continue
    time.sleep(0.5)
    mcp.call("tabs_close", tabId=tab)

    if args.no_chat:
        return
    chat(m, mcp, base, args)


def chat(m, mcp, base, args):

    print("== Sidebar chat in one of the user's own tabs")
    m.cmd("Marionette:SetContext", {"value": "content"})
    handle = m.cmd("WebDriver:NewWindow", {"type": "tab", "focus": True})["handle"]
    m.cmd("WebDriver:SwitchToWindow", {"handle": handle})
    m.cmd("WebDriver:Navigate", {"url": base + "/index.html"})
    m.cmd("Marionette:SetContext", {"value": "chrome"})
    m.js("SidebarController.show(arguments[0]); return true", SIDEBAR_ID)
    time.sleep(3)
    box = m.js("const r = document.getElementById('sidebar-box').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]")
    print("  sidebar box:", box)
    bx, by, bw, bh = box
    m.click(bx + bw - 25, by + 74)  # Settings
    time.sleep(1)
    m.click(bx + 147, by + 193)  # Model select: Claude Code default -> Opus -> Sonnet -> Haiku
    time.sleep(0.7)
    for _ in range(3):
        m.key("ArrowDown", "ArrowDown", 40)
    m.key("Enter", "Enter", 13)
    time.sleep(0.7)
    m.click(bx + 247, by + 127)  # Done
    time.sleep(1)
    m.click(bx + bw / 2 - 10, by + bh - 89)  # the composer
    m.type("Book the Quiet Room for Friday at 14:00 for Ada Lovelace (ada@example.com) and tick the rules "
           "box, but don't submit it yet.")
    m.key("Enter", "Enter", 13)
    time.sleep(args.prompt_wait)
    m.shot("sidebar-permission")
    m.key("Enter", "Enter", 13)  # "Allow once" has the focus
    done = lambda: m.content("return document.getElementById('rules').checked && "  # noqa: E731
                             "document.getElementById('time').value === '14:00'")
    print("  form filled:", wait_until(done, 180, 2))
    time.sleep(args.finish_wait)
    m.shot("sidebar-chat")


if __name__ == "__main__":
    main()
