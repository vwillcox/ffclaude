"""
A minimal Marionette client (the protocol Firefox's --marionette flag serves), standard library only.

Used by tests/e2e.py to load the add-on temporarily in browsers that refuse unsigned add-ons (regular
Firefox), and by tools/screenshots.py to drive and capture the browser window.
"""
import base64
import json
import os
import socket
import time


class Marionette:
    """Just enough of the Marionette protocol to run chrome-context scripts and take screenshots."""

    def __init__(self, port, timeout=60, chrome=True):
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
        if chrome:  # needs MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 in the browser's environment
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

    def install_addon(self, path, temporary=True):
        """Installs an add-on (an .xpi or an unpacked folder); temporary, like about:debugging, works for
        unsigned add-ons in every Firefox. Returns the add-on id."""
        return self.cmd("Addon:Install", {"path": os.path.abspath(path), "temporary": temporary}).get("value")

    def shot(self, path):
        """Saves a PNG of the whole browser window (in chrome context) or the page (in content context)."""
        data = self.cmd("WebDriver:TakeScreenshot", {"full": False})["value"]
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(base64.b64decode(data))
        return path


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]
