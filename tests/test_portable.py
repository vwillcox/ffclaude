#!/usr/bin/env python3
"""
Cross-platform smoke tests for the native host and MCP server (Linux, macOS and Windows).

They start the real bridge twice, the way Firefox and Claude Code do, play the extension's part
over native messaging, and check that a tool call travels MCP server -> host -> extension and
back. Each test runs once per transport the system supports: Unix sockets (Linux, macOS) and
localhost TCP with a mutual handshake (Windows, and forced elsewhere with FFCLAUDE_TRANSPORT=tcp).

    python -m unittest tests/test_portable.py
"""
import hmac
import json
import os
import queue
import secrets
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


def mac(token, role, nonce):
    """The TCP handshake's proof (docs/PROTOCOL.md), computed independently of the bridge's code."""
    return hmac.new(token.encode("ascii"), ("ffclaude-%s:%s" % (role, nonce)).encode("ascii"), "sha256").hexdigest()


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

    def tcp_info(self):
        _env, _browser, ack = self.start("tcp")
        with open(ack["socket"]) as f:
            info = json.load(f)
        self.assertEqual(len(info["token"]), 64)
        return info

    def connect(self, info):
        s = socket.create_connection(("127.0.0.1", info["port"]), TIMEOUT)
        s.settimeout(TIMEOUT)
        self.addCleanup(s.close)
        return s, s.makefile("rb")

    def assert_closed(self, s, f, why):
        try:
            self.assertEqual(f.readline(), b"", why)
        except ConnectionResetError:  # Windows resets instead of closing cleanly
            pass

    def test_tcp_clients_must_prove_they_know_the_secret(self):
        info = self.tcp_info()
        token = info["token"]
        # The old protocol (the secret itself as the first line), requests without a handshake and malformed
        # hellos all get the connection closed, without even the host's proof.
        for first_line in (json.dumps({"auth": token}).encode() + b"\n",
                           b'{"id": "1", "tool": "tabs_context", "args": {}}\n',
                           b'{"hello": "not a nonce"}\n'):
            s, f = self.connect(info)
            s.sendall(first_line)
            self.assert_closed(s, f, "the host answered a client that didn't start the handshake")
        # A proper hello gets the host's proof, but a wrong answer still gets nothing more.
        s, f = self.connect(info)
        nonce = "1" * 32
        s.sendall(json.dumps({"hello": nonce}).encode() + b"\n")
        challenge = json.loads(f.readline())
        self.assertEqual(challenge["proof"], mac(token, "host", nonce))
        s.sendall(json.dumps({"auth": mac("0" * 64, "client", challenge["nonce"])}).encode() + b"\n")
        self.assert_closed(s, f, "the host accepted a client that doesn't know the secret")

    def test_tcp_handshake_then_large_requests(self):
        info = self.tcp_info()
        s, f = self.connect(info)
        nonce = secrets.token_hex(16)
        s.sendall(json.dumps({"hello": nonce}).encode() + b"\n")
        challenge = json.loads(f.readline())
        self.assertEqual(challenge["proof"], mac(info["token"], "host", nonce), "the host's proof is wrong")
        s.sendall(json.dumps({"auth": mac(info["token"], "client", challenge["nonce"])}).encode() + b"\n")
        self.assertEqual(json.loads(f.readline()), {"auth": "ok"})
        # After the handshake, lines may be large (screenshots, uploads): well over the pre-handshake limit.
        big = {"id": "1", "tool": "tabs_context", "args": {"padding": "x" * 300000}, "scope": "mcp"}
        s.sendall(json.dumps(big).encode() + b"\n")
        self.assertEqual(json.loads(f.readline())["id"], "1")

    def test_tcp_strangers_cant_make_the_host_buffer_much(self):
        info = self.tcp_info()
        s, f = self.connect(info)
        started = time.monotonic()
        try:
            s.sendall(b"x" * 200000)  # no newline, far over the pre-handshake limit
        except OSError:
            pass  # the host may close the connection while this is still sending
        self.assert_closed(s, f, "the host kept reading a huge unauthenticated line")
        # Closed because of the size limit, not just the 5 s handshake timeout.
        self.assertLess(time.monotonic() - started, 2.5, "the host buffered the line until the handshake timed out")
        # ... and the host still serves real clients.
        s, f = self.connect(info)
        nonce = secrets.token_hex(16)
        s.sendall(json.dumps({"hello": nonce}).encode() + b"\n")
        challenge = json.loads(f.readline())
        s.sendall(json.dumps({"auth": mac(info["token"], "client", challenge["nonce"])}).encode() + b"\n")
        self.assertEqual(json.loads(f.readline()), {"auth": "ok"})

    def test_mcp_client_refuses_a_port_that_isnt_its_bridge(self):
        # A host died and left its .port file; another local user now listens on that port. The MCP client must
        # notice the impostor can't prove it knows the secret, and send it nothing (no tool calls, no uploads).
        env = sandbox_env(self.root, "tcp")
        directory = endpoint_dir(self.root)
        os.makedirs(directory, exist_ok=True)
        if not WINDOWS:
            os.chmod(directory, 0o700)
        impostor = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        impostor.bind(("127.0.0.1", 0))
        impostor.listen(8)
        self.addCleanup(impostor.close)
        received = []

        def serve():
            while True:
                try:
                    conn, _ = impostor.accept()
                except OSError:
                    return
                with conn:
                    conn.settimeout(5)
                    f = conn.makefile("rb")
                    try:
                        while True:
                            line = f.readline()
                            if not line:
                                break
                            received.append(line)
                            conn.sendall(json.dumps({"auth": "ok", "proof": "0" * 64, "nonce": "a" * 32}).encode()
                                         + b"\n")
                    except OSError:
                        pass

        threading.Thread(target=serve, daemon=True).start()
        # Named after a live process (this one), so the client doesn't skip it as stale.
        port_file = os.path.join(directory, "%d.port" % os.getpid())
        with open(port_file, "w") as f:
            json.dump({"port": impostor.getsockname()[1], "token": "b" * 64}, f)
        if not WINDOWS:
            os.chmod(port_file, 0o600)
        mcp = McpClient(env, self.root)
        mcp.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                   "clientInfo": {"name": "test", "version": "1"}})
        result = mcp.request("tools/call", {"name": "tabs_context", "arguments": {}})["result"]
        mcp.close()
        self.assertTrue(result.get("isError"), result)
        self.assertTrue(received, "the client never tried the port")
        for line in received:
            self.assertIn(b'"hello"', line, "the client sent the impostor more than its hello: %r" % line)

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
