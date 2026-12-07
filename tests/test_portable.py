#!/usr/bin/env python3
"""
Cross-platform smoke tests for the native host and MCP server (Linux, macOS and Windows).

They start the real bridge twice, the way Firefox and Claude Code do, play the extension's part
over native messaging, and check that a tool call travels MCP server -> host -> extension and
back. Each test runs once per transport the system supports: Unix sockets (Linux, macOS) and
localhost TCP with a token (Windows, and forced elsewhere with FFCLAUDE_TRANSPORT=tcp).

    python -m unittest tests/test_portable.py
"""
import json
import os
import queue
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "native-host", "ffclaude_bridge.py")
WINDOWS = os.name == "nt"
TRANSPORTS = ["tcp"] if WINDOWS else ["unix", "tcp"]
TIMEOUT = 20


def sandbox_env(root, transport):
    """An environment whose ffclaude folders all live under root."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("FFCLAUDE_", "XDG_"))}
    env.pop("CLAUDECODE", None)
    if WINDOWS:
        env["LOCALAPPDATA"] = os.path.join(root, "local")
        env["APPDATA"] = os.path.join(root, "roaming")
    else:
        run = os.path.join(root, "run")
        os.makedirs(run, 0o700, exist_ok=True)
        env.update(XDG_RUNTIME_DIR=run, XDG_CONFIG_HOME=os.path.join(root, "config"),
                   XDG_CACHE_HOME=os.path.join(root, "cache"), XDG_DATA_HOME=os.path.join(root, "data"))
    if transport == "tcp":
        env["FFCLAUDE_TRANSPORT"] = "tcp"
    return env


def endpoint_dir(root):
    return os.path.join(root, "local", "ffclaude", "run") if WINDOWS else os.path.join(root, "run", "ffclaude")


class FakeBrowser:
    """Starts the host like Firefox does and answers tool calls like the extension."""

    def __init__(self, env, cwd):
        self.proc = subprocess.Popen([sys.executable, SCRIPT, "manifest.json", "ffclaude@ffclaude.local"],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                     env=env, cwd=cwd)
        self.inbox = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def send(self, msg):
        body = json.dumps(msg).encode("utf-8")
        self.proc.stdin.write(struct.pack("<I", len(body)) + body)
        self.proc.stdin.flush()

    def _read(self):
        out = self.proc.stdout
        while True:
            header = out.read(4)
            if len(header) < 4:
                return
            msg = json.loads(out.read(struct.unpack("<I", header)[0]).decode("utf-8"))
            if msg.get("type") == "tool_call":  # the extension's job: run the tool, reply
                self.send({"type": "tool_result", "id": msg["id"], "result": {"content": [
                    {"type": "text", "text": "ran %s for %s" % (msg["tool"], msg["scope"])}]}})
            self.inbox.put(msg)

    def expect(self, kind):
        deadline = time.monotonic() + TIMEOUT
        while time.monotonic() < deadline:
            try:
                msg = self.inbox.get(timeout=0.5)
            except queue.Empty:
                continue
            if msg.get("type") == kind:
                return msg
        raise AssertionError("no %s message from the host" % kind)

    def close(self):
        try:
            self.proc.stdin.close()  # the browser going away: the host must exit
            return self.proc.wait(TIMEOUT)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            raise
        finally:
            self.proc.stdout.close()


class McpClient:
    def __init__(self, env, cwd):
        self.proc = subprocess.Popen([sys.executable, SCRIPT, "mcp"], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, cwd=cwd)
        self.next_id = 0

    def request(self, method, params=None):
        self.next_id += 1
        msg = {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params or {}}
        self.proc.stdin.write((json.dumps(msg) + "\n").encode())
        self.proc.stdin.flush()
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise AssertionError("MCP server exited")
            reply = json.loads(line)
            if reply.get("id") == self.next_id:
                return reply

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(TIMEOUT)
        self.proc.stdout.close()


class PortableTests(unittest.TestCase):
    def setUp(self):
        # Short and real: macOS limits Unix socket paths to 104 bytes, and its $TMPDIR is long.
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="ffc-", dir=None if WINDOWS else "/tmp"))
        self.addCleanup(shutil.rmtree, self.root, True)

    def start(self, transport):
        env = sandbox_env(self.root, transport)
        browser = FakeBrowser(env, self.root)
        self.addCleanup(lambda: browser.proc.poll() is None and browser.close())
        browser.send({"type": "hello", "version": "test"})
        ack = browser.expect("hello_ack")
        return env, browser, ack

    def test_tool_call_round_trip(self):
        for transport in TRANSPORTS:
            with self.subTest(transport=transport):
                env, browser, ack = self.start(transport)
                endpoint = ack["socket"]
                self.assertTrue(endpoint and os.path.exists(endpoint), ack)
                self.assertTrue(endpoint.endswith(".port" if transport == "tcp" else ".sock"), endpoint)
                if not WINDOWS:
                    self.assertEqual(os.stat(endpoint).st_mode & 0o777, 0o600)

                mcp = McpClient(env, self.root)
                init = mcp.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                                  "clientInfo": {"name": "test", "version": "1"}})
                self.assertEqual(init["result"]["serverInfo"]["name"], "ffclaude")
                names = {t["name"] for t in mcp.request("tools/list")["result"]["tools"]}
                self.assertIn("computer", names)
                result = mcp.request("tools/call", {"name": "tabs_context", "arguments": {}})["result"]
                self.assertFalse(result.get("isError"), result)
                self.assertEqual(result["content"][0]["text"], "ran tabs_context for mcp")
                mcp.close()

                self.assertEqual(browser.close(), 0)
                self.assertFalse(os.path.exists(endpoint), "endpoint not removed on exit")

    def test_tcp_requires_the_token(self):
        _env, _browser, ack = self.start("tcp")
        with open(ack["socket"]) as f:
            info = json.load(f)
        self.assertEqual(len(info["token"]), 64)
        for first_line in (b'{"auth": "wrong"}\n', b'{"id": "1", "tool": "tabs_context", "args": {}}\n'):
            with socket.create_connection(("127.0.0.1", info["port"]), TIMEOUT) as s:
                s.sendall(first_line)
                s.settimeout(TIMEOUT)
                self.assertEqual(s.recv(4096), b"", "the host answered a client without the token")
        with socket.create_connection(("127.0.0.1", info["port"]), TIMEOUT) as s:
            s.sendall(json.dumps({"auth": info["token"]}).encode() + b"\n")
            s.settimeout(TIMEOUT)
            f = s.makefile("rb")
            self.assertEqual(json.loads(f.readline()), {"auth": "ok"})
            s.sendall(b'{"id": "1", "tool": "tabs_context", "args": {}, "scope": "mcp"}\n')
            self.assertEqual(json.loads(f.readline())["id"], "1")

    def test_stale_endpoint_files_are_removed(self):
        directory = endpoint_dir(self.root)
        os.makedirs(directory, exist_ok=True)
        if not WINDOWS:
            os.chmod(directory, 0o700)
        stale = os.path.join(directory, "999999.port")
        with open(stale, "w") as f:
            json.dump({"port": 9, "token": "x"}, f)
        self.start("tcp")
        self.assertFalse(os.path.exists(stale), "stale .port file left behind")


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux folder layout")
class ManifestFolderTests(unittest.TestCase):
    """Where install.py registers the native host on Linux. The rules come from running each browser
    (see the comment in install.manifest_dirs); these tests keep them from drifting."""

    def dirs(self, layout, for_install=True):
        home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, home, True)
        for d in layout:
            os.makedirs(os.path.join(home, d))
        env = {k: v for k, v in os.environ.items() if not k.startswith("XDG_")}
        env["HOME"] = home
        sys.path.insert(0, ROOT)
        sys.dont_write_bytecode = True
        import install
        from unittest import mock
        with mock.patch.dict(os.environ, env, clear=True):
            return [os.path.relpath(d, home) for d in install.manifest_dirs(for_install)]

    def test_always_registers_in_dot_mozilla(self):
        # Fresh Firefox/Zen/Floorp installs keep their profile under ~/.config but read only ~/.mozilla.
        got = self.dirs([".config/mozilla/firefox", ".config/zen", ".config/floorp"])
        self.assertIn(".mozilla/native-messaging-hosts", got)
        self.assertEqual(self.dirs([]), [".mozilla/native-messaging-hosts"])

    def test_never_creates_zen_or_floorp_folders(self):
        # Creating ~/.zen or ~/.floorp makes those browsers switch to a new, empty profile.
        got = self.dirs([".zen", ".floorp", ".config/zen"])
        self.assertFalse([d for d in got if d.startswith((".zen", ".floorp"))], got)

    def test_librewolf_and_waterfox_folders_when_present(self):
        got = self.dirs([".librewolf", ".waterfox"])
        self.assertIn(".librewolf/native-messaging-hosts", got)
        self.assertIn(".waterfox/native-messaging-hosts", got)
        self.assertNotIn(".waterfox/native-messaging-hosts", self.dirs([]))

    def test_uninstall_cleans_every_folder_ever_used(self):
        got = self.dirs([], for_install=False)
        for d in (".mozilla", ".config/mozilla", ".librewolf", ".waterfox", ".zen", ".floorp"):
            self.assertIn(d + "/native-messaging-hosts", got)


class DiagnoseTests(unittest.TestCase):
    def test_diagnose_reports_and_hides_the_home_folder(self):
        """install.py --diagnose is what bug reports ask for: it must run everywhere, change nothing,
        and never print the home folder's real path."""
        home = os.path.expanduser("~")
        r = subprocess.run([sys.executable, os.path.join(ROOT, "install.py"), "--diagnose"], cwd=ROOT,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120)
        out = r.stdout.decode("utf-8", "replace")
        self.assertEqual(r.returncode, 0, out)
        for label in ("ffclaude", "OS", "Python", "Native host", "Claude Code", "Bridge", "Log file"):
            self.assertRegex(out, r"(?m)^%s\s" % label)
        if len(home) > 1:
            self.assertNotIn(home + os.sep, out)


if __name__ == "__main__":
    unittest.main()
