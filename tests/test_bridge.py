"""Tests for native-host/ffclaude_bridge.py (native-messaging host + MCP server).

Run from the project root:

    python3 -m unittest tests/test_bridge.py

Everything runs inside a throwaway directory: HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME
and XDG_RUNTIME_DIR all point into it, PATH contains only a python3 symlink, and the sidebar chat
uses a fake `claude` script, so the real Claude Code CLI is never run.
"""

import base64
import hashlib
import importlib.util
import itertools
import json
import os
import queue
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "native-host", "ffclaude_bridge.py")
with open(SCRIPT, encoding="utf-8") as _f:  # the bridge's own version, so release bumps don't break tests
    VERSION = next(line.split('"')[1] for line in _f if line.startswith("VERSION = "))
TOOLS_JSON = os.path.join(ROOT, "extension", "tools.json")
PROTOCOL_MD = os.path.join(ROOT, "docs", "PROTOCOL.md")
FRAME_LIMIT = 1024 * 1024
TIMEOUT = 10.0

if os.name == "nt":  # fake claude, signals and Unix sockets; tests/test_portable.py covers Windows
    raise unittest.SkipTest("test_bridge.py needs a POSIX system")

NOT_CONNECTED = (
    "Can't reach Zen/Firefox: the ffclaude extension isn't connected. Make sure the browser is "
    "running with the ffclaude extension installed (and that install.py has been run). If ffclaude was "
    "just updated, restart the browser."
)

# 1x1 transparent PNG
PNG_B64 = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA"
           "60e6kgAAAABJRU5ErkJggg==")

FAKE_CLAUDE = r'''#!@PYTHON@
# Fake `claude -p --input-format stream-json --output-format stream-json` for the tests.
import json, os, signal, sys

args = sys.argv[1:]
with open(@ARGV_LOG@, "a") as f:
    f.write(json.dumps({"pid": os.getpid(), "argv": args, "cwd": os.getcwd(),
                        "path": os.environ.get("PATH", "")}) + "\n")
signal.signal(signal.SIGINT, lambda *a: os._exit(130))
sys.stderr.write("fake-claude started\n")
sys.stderr.flush()
session = args[args.index("--resume") + 1] if "--resume" in args else "sess-%d" % os.getpid()


def emit(obj):
    obj.setdefault("session_id", session)
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


for line in sys.stdin:
    with open(@INPUT_LOG@, "a") as f:
        f.write(line)
    text = json.loads(line)["message"]["content"][0]["text"]
    if text.startswith("IGNORE_SIGINT"):
        signal.signal(signal.SIGINT, signal.SIG_IGN)
    emit({"type": "system", "subtype": "init", "model": "fake", "tools": [],
          "mcp_servers": [{"name": "browser", "status": "connected"}]})
    emit({"type": "stream_event", "parent_tool_use_id": None,
          "event": {"type": "content_block_delta", "index": 0,
                    "delta": {"type": "text_delta", "text": "echo: " + text}}})
    if text == "LONG":
        content = [{"type": "text", "text": "x" * 30000}]
    elif text == "HUGE":
        content = [{"type": "text", "text": "y" * 19000} for _ in range(60)]
    else:
        content = [{"type": "text", "text": "echo: " + text},
                   {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                                "data": "iVBORw0KGgo" * 1000}}]
    emit({"type": "assistant", "message": {"id": "msg_1", "role": "assistant", "content": content}})
    emit({"type": "user", "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "toolu_1", "is_error": False,
         "content": [{"type": "text", "text": "shot"},
                     {"type": "image", "data": "QUFBQQ==" * 500, "mimeType": "image/png"}]}]}})
    emit({"type": "result", "subtype": "success", "is_error": False, "result": "echo: " + text,
          "num_turns": 1, "duration_ms": 1})
'''


def doc_block(heading_prefix):
    """The fenced block under a '### <heading_prefix>...' heading of PROTOCOL.md, or None."""
    try:
        with open(PROTOCOL_MD, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    i = text.find("### " + heading_prefix)
    if i < 0:
        return None
    start = text.index("```\n", i) + 4
    return text[start:text.index("\n```", start)]


def load_tools():
    with open(TOOLS_JSON, encoding="utf-8") as f:
        return json.load(f)


def text_of(result):
    return "\n".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text")


def make_dead_socket(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    s.close()  # the file stays behind, nobody listens


def pid_gone(pid, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    return False


def flag_value(argv, flag):
    i = argv.index(flag)
    return argv[i + 1]


class Sandbox:
    """Temp home/config/cache/data/runtime dirs; nothing touches the real home."""

    def __init__(self):
        # /tmp on macOS: its $TMPDIR is long, and Unix socket paths are limited to 104 bytes there.
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="ffclaude-test-",
                                                      dir="/tmp" if sys.platform == "darwin" else None))
        self.home = os.path.join(self.root, "home")
        self.run = os.path.join(self.root, "run")
        self.bin = os.path.join(self.root, "bin")
        self.work = os.path.join(self.root, "work")
        self.config_dir = os.path.join(self.home, ".config", "ffclaude")
        self.cache = os.path.join(self.home, ".cache")
        self.data = os.path.join(self.home, ".local", "share")
        for d in (self.home, self.run, self.bin, self.work, self.config_dir):
            os.makedirs(d)
        os.chmod(self.run, 0o700)
        os.symlink(sys.executable, os.path.join(self.bin, "python3"))
        self.env = dict((k, v) for k, v in os.environ.items()
                        if not (k.startswith("FFCLAUDE_") or k.startswith("XDG_")
                                or k in ("CLAUDECODE", "HOME", "PATH")))
        self.env.update({
            "HOME": self.home,
            "XDG_CONFIG_HOME": os.path.join(self.home, ".config"),
            "XDG_CACHE_HOME": self.cache,
            "XDG_DATA_HOME": self.data,
            "XDG_RUNTIME_DIR": self.run,
            "PATH": self.bin,
        })
        self.argv_log = os.path.join(self.root, "claude-argv.jsonl")
        self.input_log = os.path.join(self.root, "claude-stdin.jsonl")
        self.logs = itertools.count(1)

    @property
    def socket_dir(self):
        return os.path.join(self.run, "ffclaude")

    def log_file(self, name):
        return open(os.path.join(self.root, "%s-%d.log" % (name, next(self.logs))), "wb")

    def write_config(self, cfg):
        with open(os.path.join(self.config_dir, "config.json"), "w") as f:
            json.dump(cfg, f)

    def write_fake_claude(self):
        path = os.path.join(self.root, "fake-claude")
        src = (FAKE_CLAUDE.replace("@PYTHON@", sys.executable)
               .replace("@ARGV_LOG@", repr(self.argv_log))
               .replace("@INPUT_LOG@", repr(self.input_log)))
        with open(path, "w") as f:
            f.write(src)
        os.chmod(path, 0o755)
        return path

    def argv_records(self):
        try:
            with open(self.argv_log) as f:
                return [json.loads(line) for line in f if line.strip()]
        except FileNotFoundError:
            return []

    def cleanup(self):
        shutil.rmtree(self.root, ignore_errors=True)


class FakeExtension:
    """Launches the native host the way Firefox does and plays the extension's part."""

    def __init__(self, sandbox, extra_env=None, delays=None):
        env = dict(sandbox.env)
        env.update(extra_env or {})
        self.stderr = sandbox.log_file("host-stderr")
        self.proc = subprocess.Popen(
            [SCRIPT, "/fake/manifest.json", "ffclaude@ffclaude.local"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr, env=env,
            cwd=sandbox.work)
        self.delays = delays or {}
        self.write_lock = threading.Lock()
        self.frame_sizes = []
        self.messages = []
        self.tool_calls = []
        self.blobs = {}
        self.hello_q = queue.Queue()
        self.chat_q = queue.Queue()
        self.eof = threading.Event()
        self.closed = False
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def send(self, msg):
        body = json.dumps(msg).encode("utf-8")
        with self.write_lock:
            self.proc.stdin.write(struct.pack("<I", len(body)) + body)
            self.proc.stdin.flush()

    def hello(self):
        self.send({"type": "hello", "version": VERSION})
        return self.hello_q.get(timeout=TIMEOUT)

    def _read(self):
        stream = self.proc.stdout
        while True:
            header = stream.read(4)
            if len(header) < 4:
                break
            (length,) = struct.unpack("<I", header)
            body = stream.read(length)
            self.frame_sizes.append(length)
            msg = json.loads(body.decode("utf-8"))
            kind = msg.get("type")
            if kind == "blob_chunk":
                self.messages.append({"type": "blob_chunk", "blobId": msg["blobId"], "seq": msg["seq"],
                                      "len": len(msg["data"]), "done": msg["done"]})
                self.blobs.setdefault(msg["blobId"], {})[msg["seq"]] = msg
                continue
            self.messages.append(msg)
            if kind == "hello_ack":
                self.hello_q.put(msg)
            elif kind == "tool_call":
                self.tool_calls.append(msg)
                self._answer(msg)
            elif isinstance(kind, str) and kind.startswith("chat_"):
                self.chat_q.put(msg)
        self.eof.set()

    def _answer(self, msg):
        reply = {"type": "tool_result", "id": msg["id"], "result": self._result_for(msg)}
        delay = self.delays.get(msg["tool"])
        if delay:
            threading.Timer(delay, self.send, args=(reply,)).start()
        else:
            self.send(reply)

    def _result_for(self, msg):
        tool, args = msg["tool"], msg["args"]
        if tool == "computer" and args.get("action") in ("screenshot", "zoom"):
            return {"content": [{"type": "text", "text": "Screenshot of tab %s" % args.get("tabId")},
                                {"type": "image", "data": PNG_B64, "mimeType": "image/png"}]}
        if tool == "file_upload":
            files = []
            for f in msg.get("files") or []:
                chunks = self.blobs.pop(f["blobId"], {})
                seqs = sorted(chunks)
                ordered = (seqs == list(range(len(seqs))) and bool(seqs) and chunks[seqs[-1]]["done"]
                           and not any(chunks[s]["done"] for s in seqs[:-1]))
                raw = base64.b64decode("".join(chunks[s]["data"] for s in seqs))
                files.append({"name": f["name"], "mime": f["mime"], "chunks": len(seqs),
                              "ordered": ordered, "size": len(raw),
                              "sha256": hashlib.sha256(raw).hexdigest()})
            return {"content": [{"type": "text", "text": json.dumps({"files": files})}]}
        return {"content": [{"type": "text", "text": json.dumps(
            dict({"tool": tool, "args": args, "scope": msg["scope"], "id": msg["id"]},
                 **({"chatId": msg["chatId"]} if "chatId" in msg else {})))}]}

    def close(self, timeout=10.0):
        if self.closed:
            return self.proc.returncode
        self.closed = True
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            return self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            raise
        finally:
            self.proc.stdout.close()
            self.stderr.close()


class McpClient:
    """Minimal MCP client: newline-delimited JSON-RPC over the server's stdio."""

    def __init__(self, sandbox, scope=None, sock=None, cwd=None, extra_env=None):
        env = dict(sandbox.env)
        if scope:
            env["FFCLAUDE_SCOPE"] = scope
        if sock:
            env["FFCLAUDE_SOCKET"] = sock
        env.update(extra_env or {})
        self.stderr = sandbox.log_file("mcp-stderr")
        self.proc = subprocess.Popen(
            [sys.executable, SCRIPT, "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=self.stderr, env=env, cwd=cwd or sandbox.work)
        self.ids = itertools.count(1)
        self.responses = {}
        self.order = []
        self.cond = threading.Condition()
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def _read(self):
        for line in self.proc.stdout:
            msg = json.loads(line)
            with self.cond:
                self.responses[msg.get("id")] = msg
                self.order.append(msg.get("id"))
                self.cond.notify_all()

    def send(self, obj):
        self.proc.stdin.write((json.dumps(obj) + "\n").encode("utf-8"))
        self.proc.stdin.flush()

    def start(self, method, params=None):
        mid = next(self.ids)
        self.send({"jsonrpc": "2.0", "id": mid, "method": method, "params": params or {}})
        return mid

    def wait(self, mid, timeout=TIMEOUT):
        with self.cond:
            if not self.cond.wait_for(lambda: mid in self.responses, timeout):
                raise AssertionError("no response to request %r within %s s" % (mid, timeout))
            return self.responses[mid]

    def request(self, method, params=None, timeout=TIMEOUT):
        return self.wait(self.start(method, params), timeout)

    def call(self, name, args, timeout=TIMEOUT):
        reply = self.request("tools/call", {"name": name, "arguments": args}, timeout)
        assert "result" in reply, reply
        return reply["result"]

    def close(self):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdout.close()
        self.stderr.close()


class BridgeTestCase(unittest.TestCase):
    def setUp(self):
        self.sb = Sandbox()
        self.addCleanup(self.sb.cleanup)

    def start_host(self, **kw):
        ext = FakeExtension(self.sb, **kw)
        self.addCleanup(ext.close)
        return ext

    def start_mcp(self, **kw):
        client = McpClient(self.sb, **kw)
        self.addCleanup(client.close)
        return client


# --------------------------------------------------------------------------- host + socket

class HostTests(BridgeTestCase):
    def test_hello_ack_socket_permissions_and_stale_cleanup(self):
        os.makedirs(self.sb.socket_dir, 0o755)
        os.chmod(self.sb.socket_dir, 0o755)
        dead = [os.path.join(self.sb.socket_dir, n) for n in ("999999999.sock", "1.sock", "junk.sock")]
        for path in dead:
            make_dead_socket(path)
        ext = self.start_host()
        ack = ext.hello()
        expected = os.path.join(self.sb.socket_dir, "%d.sock" % ext.proc.pid)
        self.assertEqual(ack["type"], "hello_ack")
        self.assertEqual(ack["version"], VERSION)
        self.assertEqual(ack["protocol"], 1)  # bridges before 0.0.4 sent none: the add-on reads that as 1
        self.assertEqual(ack["socket"], expected)
        self.assertEqual(stat.S_IMODE(os.stat(self.sb.socket_dir).st_mode), 0o700)
        self.assertTrue(stat.S_ISSOCK(os.lstat(expected).st_mode))
        self.assertEqual(stat.S_IMODE(os.lstat(expected).st_mode), 0o600)
        for path in dead:
            self.assertFalse(os.path.exists(path), path)

        self.assertEqual(ext.close(), 0)
        self.assertFalse(os.path.exists(expected), "socket not removed on exit")

    def test_second_host_keeps_live_socket(self):
        first = self.start_host()
        first_sock = first.hello()["socket"]
        second = self.start_host()
        second_sock = second.hello()["socket"]
        self.assertNotEqual(first_sock, second_sock)
        self.assertTrue(os.path.exists(first_sock), "a live host's socket was removed")

    def test_socket_relay_routes_by_client_and_id(self):
        ext = self.start_host(delays={"navigate": 0.5})
        sock_path = ext.hello()["socket"]
        clients = []
        for _ in range(2):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(TIMEOUT)
            s.connect(sock_path)
            self.addCleanup(s.close)
            clients.append(s.makefile("rwb"))
        slow, fast = clients
        slow.write(json.dumps({"id": "1", "tool": "navigate", "args": {"url": "example.com"},
                               "scope": "mcp"}).encode() + b"\n")
        slow.flush()
        fast.write(json.dumps({"id": "1", "tool": "tabs_context", "args": {},
                               "scope": "bogus"}).encode() + b"\n")
        fast.flush()
        fast_reply = json.loads(fast.readline())
        slow_reply = json.loads(slow.readline())
        self.assertEqual(fast_reply["id"], "1")
        self.assertEqual(slow_reply["id"], "1")
        # Every reply says which bridge answered, so an MCP server from an updated checkout can tell.
        self.assertEqual((fast_reply["version"], slow_reply["version"]), (VERSION, VERSION))
        fast_body = json.loads(text_of(fast_reply["result"]))
        slow_body = json.loads(text_of(slow_reply["result"]))
        self.assertEqual(fast_body["tool"], "tabs_context")
        self.assertEqual(fast_body["scope"], "mcp")  # unknown scope falls back to "mcp"
        self.assertEqual(slow_body["tool"], "navigate")
        self.assertEqual(slow_body["args"], {"url": "example.com"})
        ids = [c["id"] for c in ext.tool_calls]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertTrue(all(isinstance(i, str) for i in ids))

        fast.write(b"this is not json\n")
        fast.flush()
        self.assertIn("error", json.loads(fast.readline()))


# --------------------------------------------------------------------------- MCP server

class McpServerTests(BridgeTestCase):
    def setUp(self):
        super().setUp()
        self.ext = self.start_host(delays={"navigate": 1.0})
        self.sock = self.ext.hello()["socket"]
        self.mcp = self.start_mcp()

    def test_initialize_ping_and_unknown_method(self):
        reply = self.mcp.request("initialize", {"protocolVersion": "2025-03-26", "capabilities": {},
                                                "clientInfo": {"name": "test", "version": "1"}})
        result = reply["result"]
        self.assertEqual(reply["jsonrpc"], "2.0")
        self.assertEqual(result["protocolVersion"], "2025-03-26")
        self.assertEqual(result["capabilities"], {"tools": {"listChanged": False}})
        self.assertEqual(result["serverInfo"], {"name": "ffclaude", "version": VERSION})
        self.assertIn("tabs_context", result["instructions"])
        expected = doc_block("MCP_INSTRUCTIONS")
        if expected is not None:
            self.assertEqual(result["instructions"], expected)
        self.mcp.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.assertEqual(self.mcp.request("initialize", {"protocolVersion": "1999-01-01"})
                         ["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(self.mcp.request("initialize", {"protocolVersion": "2025-11-25"})
                         ["result"]["protocolVersion"], "2025-11-25")
        self.assertEqual(self.mcp.request("ping")["result"], {})
        error = self.mcp.request("resources/list")["error"]
        self.assertEqual(error["code"], -32601)
        self.assertNotIn(None, self.mcp.responses)  # the notification got no reply

    def test_tools_list(self):
        defs = load_tools()
        tools = self.mcp.request("tools/list")["result"]["tools"]
        self.assertEqual(len(tools), len(defs))
        self.assertEqual([t["name"] for t in tools], [d["name"] for d in defs])
        for tool, d in zip(tools, defs):
            self.assertEqual(tool["inputSchema"], d["input_schema"])
            self.assertEqual(tool["description"], d["description"])
            self.assertNotIn("input_schema", tool)
            self.assertNotIn("mcpOnly", tool)
        self.assertIn("file_upload", [t["name"] for t in tools])

    def test_sidebar_scope_hides_mcp_only_tools(self):
        sidebar = self.start_mcp(scope="sidebar", sock=self.sock)
        defs = load_tools()
        tools = sidebar.request("tools/list")["result"]["tools"]
        names = [t["name"] for t in tools]
        self.assertNotIn("file_upload", names)
        self.assertEqual(len(tools), len([d for d in defs if not d.get("mcpOnly")]))
        result = sidebar.call("file_upload", {"tabId": 1, "ref": "ref_1", "paths": [__file__]})
        self.assertTrue(result.get("isError"))
        self.assertIn("Unknown tool", text_of(result))
        self.assertFalse([c for c in self.ext.tool_calls if c["tool"] == "file_upload"])
        # The sidebar session has its own system prompt; it does not get the terminal instructions.
        self.assertNotIn("instructions", sidebar.request("initialize", {})["result"])

    def test_tool_call_round_trip_and_scope(self):
        result = self.mcp.call("tabs_context", {"createIfEmpty": True})
        self.assertFalse(result.get("isError"))
        body = json.loads(text_of(result))
        self.assertEqual(body, {"tool": "tabs_context", "args": {"createIfEmpty": True},
                                "scope": "mcp", "id": body["id"]})
        sidebar = self.start_mcp(scope="sidebar", sock=self.sock)
        body = json.loads(text_of(sidebar.call("find", {"tabId": 3, "query": "search box"})))
        self.assertEqual(body["scope"], "sidebar")
        self.assertEqual(body["args"], {"tabId": 3, "query": "search box"})
        self.assertNotIn("chatId", body)
        # A sidebar chat's server passes its chat id on, so the extension knows which window to ask in.
        chat = self.start_mcp(scope="sidebar", sock=self.sock, extra_env={"FFCLAUDE_CHAT": "chat-42"})
        body = json.loads(text_of(chat.call("find", {"tabId": 3, "query": "x"})))
        self.assertEqual(body.get("chatId"), "chat-42")
        # ...but a terminal session never claims one.
        term = self.start_mcp(sock=self.sock, extra_env={"FFCLAUDE_CHAT": "chat-42"})
        body = json.loads(text_of(term.call("tabs_context", {})))
        self.assertNotIn("chatId", body)

    def test_unknown_tool(self):
        result = self.mcp.call("no_such_tool", {})
        self.assertTrue(result["isError"])
        self.assertIn("Unknown tool", text_of(result))

    def test_concurrent_calls(self):
        slow = self.mcp.start("tools/call", {"name": "navigate", "arguments": {"url": "slow.example"}})
        fast = self.mcp.start("tools/call", {"name": "tabs_context", "arguments": {}})
        self.mcp.wait(fast, timeout=0.9)
        self.assertNotIn(slow, self.mcp.responses, "calls were not handled concurrently")
        self.assertIn("navigate", text_of(self.mcp.wait(slow)["result"]))
        self.assertLess(self.mcp.order.index(fast), self.mcp.order.index(slow))

    def test_screenshot_image_and_save_to_disk(self):
        result = self.mcp.call("computer", {"action": "screenshot", "tabId": 7})
        images = [c for c in result["content"] if c["type"] == "image"]
        self.assertEqual(images, [{"type": "image", "data": PNG_B64, "mimeType": "image/png"}])
        self.assertNotIn("Saved", text_of(result))

        result = self.mcp.call("computer", {"action": "screenshot", "tabId": 7, "save_to_disk": True})
        self.assertEqual(len([c for c in result["content"] if c["type"] == "image"]), 1)
        last = result["content"][-1]
        self.assertEqual(last["type"], "text")
        path = last["text"].split(" to ", 1)[1].strip()
        shots = os.path.join(self.sb.cache, "ffclaude", "screenshots")
        self.assertEqual(os.path.dirname(path), shots)
        self.assertTrue(path.endswith(".png"))
        with open(path, "rb") as f:
            self.assertEqual(f.read(), base64.b64decode(PNG_B64))
        # the extension still saw the flag (it is part of the tool's schema)
        self.assertTrue(self.ext.tool_calls[-1]["args"]["save_to_disk"])

    def test_file_upload_is_chunked_and_reassembled(self):
        payload = os.urandom(1536 * 1024)
        path = os.path.join(self.sb.work, "data.bin")
        with open(path, "wb") as f:
            f.write(payload)
        result = self.mcp.call("file_upload", {"tabId": 1, "ref": "ref_4", "paths": [path]})
        self.assertFalse(result.get("isError"), text_of(result))
        (info,) = json.loads(text_of(result))["files"]
        self.assertEqual(info["name"], "data.bin")
        self.assertEqual(info["mime"], "application/octet-stream")
        self.assertEqual(info["size"], len(payload))
        self.assertEqual(info["sha256"], hashlib.sha256(payload).hexdigest())
        self.assertTrue(info["ordered"])
        self.assertGreaterEqual(info["chunks"], 3)

        chunks = [m for m in self.ext.messages if m["type"] == "blob_chunk"]
        self.assertEqual(len(chunks), info["chunks"])
        self.assertTrue(all(c["len"] <= 700000 for c in chunks))
        call = [m for m in self.ext.messages if m["type"] == "tool_call"][-1]
        self.assertGreater(self.ext.messages.index(call), self.ext.messages.index(chunks[-1]),
                           "blob chunks must be sent before the tool_call")
        self.assertEqual(call["files"], [{"name": "data.bin", "mime": "application/octet-stream",
                                          "blobId": chunks[0]["blobId"]}])
        self.assertEqual(call["args"]["paths"], [path])
        self.assertLess(max(self.ext.frame_sizes), FRAME_LIMIT)

    def test_file_upload_rejections(self):
        outside = os.path.join(ROOT, "extension", "tools.json")
        if any(os.path.realpath(outside).startswith(os.path.realpath(r) + os.sep)
               for r in (tempfile.gettempdir(), "/tmp", self.sb.work)):
            self.skipTest("project lives inside an allowed upload root")
        link = os.path.join(self.sb.work, "sneaky.json")
        os.symlink(outside, link)
        big = os.path.join(self.sb.work, "big.bin")
        with open(big, "wb") as f:
            f.truncate(11 * 1024 * 1024)
        cases = [
            ([outside], "outside"),
            ([link], "outside"),
            ([os.path.join(self.sb.work, "missing.txt")], "Cannot read"),
            ([self.sb.work], "not a regular file"),
            ([big], "10 MB"),
            ([], "non-empty"),
        ]
        for paths, needle in cases:
            result = self.mcp.call("file_upload", {"tabId": 1, "ref": "ref_1", "paths": paths})
            self.assertTrue(result.get("isError"), paths)
            self.assertIn(needle, text_of(result))
        self.assertFalse([c for c in self.ext.tool_calls if c["tool"] == "file_upload"])

    def test_upload_roots_env(self):
        icon = os.path.join(ROOT, "extension", "icons", "icon.svg")
        if not os.path.isfile(icon):
            self.skipTest("icon.svg not present")
        client = self.start_mcp(extra_env={"FFCLAUDE_UPLOAD_ROOTS": os.pathsep.join(
            ["/nonexistent-root", os.path.join(ROOT, "extension")])})
        result = client.call("file_upload", {"tabId": 1, "ref": "ref_1", "paths": [icon]})
        self.assertFalse(result.get("isError"), text_of(result))
        (info,) = json.loads(text_of(result))["files"]
        self.assertEqual(info["name"], "icon.svg")
        self.assertEqual(info["mime"], "image/svg+xml")
        self.assertEqual(info["size"], os.path.getsize(icon))

    def test_file_upload_refuses_hard_links(self):
        # In a shared temp folder, another user could hard-link one of this user's private files under an innocent
        # name (macOS has no protected_hardlinks), and the path check alone would pass.
        original = os.path.join(self.sb.work, "original.txt")
        with open(original, "w") as f:
            f.write("private")
        alias = os.path.join(self.sb.work, "alias.png")
        os.link(original, alias)
        result = self.mcp.call("file_upload", {"tabId": 1, "ref": "ref_1", "paths": [alias]})
        self.assertTrue(result.get("isError"), text_of(result))
        self.assertIn("hard links", text_of(result))
        self.assertFalse([c for c in self.ext.tool_calls if c["tool"] == "file_upload"])


def load_bridge():
    """The bridge as a module, for testing its helpers directly (importing it runs nothing)."""
    spec = importlib.util.spec_from_file_location("ffclaude_bridge_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class UploadSafetyTests(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="ffclaude-upload-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.allowed = os.path.join(self.root, "allowed")
        self.outside = os.path.join(self.root, "outside")
        os.makedirs(self.allowed)
        os.makedirs(self.outside)
        self.private = os.path.join(self.outside, "private.txt")
        with open(self.private, "w") as f:
            f.write("private")

    @unittest.skipIf(os.name == "nt", "Windows temp folders are per user, so there is no one to race")
    def test_a_file_swapped_after_the_check_is_not_read(self):
        # What winning the race would look like: the checked path now opens a file outside the allowed folders.
        with self.assertRaises(ValueError) as cm:
            self.bridge._read_upload("upload.txt", self.private, [self.allowed])
        self.assertIn("changed while it was being opened", str(cm.exception))

    @unittest.skipIf(os.name == "nt", "Windows temp folders are per user, so there is no one to race")
    def test_a_link_swapped_in_after_the_check_is_not_followed(self):
        link = os.path.join(self.allowed, "photo.png")
        os.symlink(self.private, link)
        with self.assertRaises(OSError):
            self.bridge._read_upload("photo.png", link, [self.allowed])

    def test_a_starting_folder_that_holds_the_home_folder_is_not_a_root(self):
        home = os.path.join(self.root, "home")
        project = os.path.join(home, "project")
        os.makedirs(project)
        saved_cwd = os.getcwd()
        saved = {k: os.environ.get(k) for k in ("HOME", "USERPROFILE")}
        try:
            os.environ["HOME"] = os.environ["USERPROFILE"] = home
            for folder in (self.root, home):  # contains the home folder, is the home folder
                os.chdir(folder)
                root, why = self.bridge._cwd_root()
                self.assertIsNone(root, folder)
                self.assertIn("home folder", why)
                self.assertNotIn(os.path.realpath(folder), self.bridge.upload_roots())
            os.chdir(project)
            self.assertEqual(self.bridge._cwd_root()[0], os.path.realpath(project))
        finally:
            os.chdir(saved_cwd)
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_windows_network_paths_are_refused_before_any_file_access(self):
        saved = self.bridge.WINDOWS
        self.bridge.WINDOWS = True
        try:
            for path in (r"\\evil.example\share\a.png", "//evil.example/share/a.png", r"\\?\UNC\evil\s\a.png",
                         r"\\.\pipe\x"):
                self.assertTrue(self.bridge._is_network_path(path), path)
            self.assertFalse(self.bridge._is_network_path(r"C:\Users\me\a.png"))
        finally:
            self.bridge.WINDOWS = saved


class McpConnectionTests(BridgeTestCase):
    def test_not_connected(self):
        os.makedirs(self.sb.socket_dir, 0o700)
        make_dead_socket(os.path.join(self.sb.socket_dir, "4242424.sock"))
        client = self.start_mcp()
        started = time.monotonic()
        result = client.call("tabs_context", {})
        self.assertLess(time.monotonic() - started, 5)
        self.assertTrue(result["isError"])
        self.assertEqual(text_of(result), NOT_CONNECTED)

        explicit = self.start_mcp(sock=os.path.join(self.sb.root, "nope.sock"))
        self.assertEqual(text_of(explicit.call("tabs_context", {})), NOT_CONNECTED)

    def test_reconnects_lazily_after_host_restart(self):
        client = self.start_mcp()
        first = self.start_host()
        first.hello()
        self.assertFalse(client.call("tabs_context", {}).get("isError"))
        self.assertEqual(len(first.tool_calls), 1)
        first.close()
        self.assertEqual(text_of(client.call("tabs_context", {})), NOT_CONNECTED)
        second = self.start_host()
        second.hello()
        result = client.call("tabs_context", {})
        self.assertFalse(result.get("isError"), text_of(result))
        self.assertEqual(len(second.tool_calls), 1)


class VersionTests(BridgeTestCase):
    """The add-on updates itself; the bridge is a git checkout. A bridge already running in the browser keeps its
    version when the checkout is updated, so the MCP server compares and passes advice on to the user."""

    def fake_host(self, version):
        """A socket answering every request as a host of `version` would (None: a host before 0.0.4, which
        didn't say)."""
        path = os.path.join(self.sb.root, "fake-%s.sock" % (version or "old"))
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(path)
        srv.listen(1)
        self.addCleanup(srv.close)

        def serve():
            try:
                conn, _ = srv.accept()
            except OSError:
                return
            with conn, conn.makefile("rwb") as f:
                for line in f:
                    req = json.loads(line)
                    reply = {"id": req["id"], "result": {"content": [{"type": "text", "text": "ok"}]}}
                    if version:
                        reply["version"] = version
                    f.write(json.dumps(reply).encode() + b"\n")
                    f.flush()

        threading.Thread(target=serve, daemon=True).start()
        return path

    def texts(self, result):
        return [c["text"] for c in result["content"]]

    def test_an_older_bridge_in_the_browser_gets_one_note(self):
        client = self.start_mcp(sock=self.fake_host(None))
        first = self.texts(client.call("tabs_context", {}))
        self.assertEqual(first[0], "ok")
        self.assertEqual(len(first), 2, first)
        self.assertIn("older than 0.0.4", first[1])
        self.assertTrue(first[1].startswith("\n\nTell the user:"), first[1])  # not run into the result's last line
        self.assertIn("restart the browser", first[1])
        self.assertEqual(self.texts(client.call("tabs_context", {})), ["ok"])  # once per session

    def test_a_newer_bridge_asks_for_a_new_claude_code_session(self):
        client = self.start_mcp(sock=self.fake_host("99.0.0"))
        texts = self.texts(client.call("tabs_context", {}))
        self.assertEqual(len(texts), 2, texts)
        self.assertIn("Restart this Claude Code session", texts[1])

    def test_matching_versions_add_nothing(self):
        client = self.start_mcp(sock=self.fake_host(VERSION))
        self.assertEqual(self.texts(client.call("tabs_context", {})), ["ok"])

    def test_version_order(self):
        key = load_bridge().version_key
        self.assertLess(key("0.0.9"), key("0.0.10"))
        self.assertLess(key("0.0.3"), key("0.1"))
        self.assertEqual(key("1.2.x"), (1, 2, 0))


# --------------------------------------------------------------------------- sidebar chats

def is_result(msg):
    return msg["type"] == "chat_event" and msg["event"].get("type") == "result"


def is_exit(msg):
    return msg["type"] == "chat_exit"


class ChatTests(BridgeTestCase):
    host_env = None

    def setUp(self):
        super().setUp()
        self.fake = self.sb.write_fake_claude()
        self.extra_bin = os.path.join(self.sb.root, "extra-bin")
        os.makedirs(self.extra_bin)
        self.sb.write_config({"claude_path": self.fake, "path": self.extra_bin})
        self.ext = self.start_host(extra_env=self.host_env)
        self.sock = self.ext.hello()["socket"]

    def chat_send(self, chat_id, prompt, session_id=None, model=None):
        self.ext.send({"type": "chat_send", "chatId": chat_id, "sessionId": session_id,
                       "model": model, "prompt": prompt})

    def wait_chat(self, pred, timeout=TIMEOUT):
        seen = []
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self.fail("timed out; got %s" % [(m["type"], m.get("event", {}).get("type")) for m in seen])
            try:
                msg = self.ext.chat_q.get(timeout=remaining)
            except queue.Empty:
                continue
            seen.append(msg)
            if pred(msg):
                return seen

    def turn(self, chat_id, prompt, **kw):
        self.chat_send(chat_id, prompt, **kw)
        return self.wait_chat(is_result)

    def session_of(self, msgs):
        return [m["event"]["session_id"] for m in msgs
                if m["type"] == "chat_event" and m["event"].get("subtype") == "init"][0]

    def test_spawn_arguments(self):
        msgs = self.turn("c1", "hello there", model="opus")
        (rec,) = self.sb.argv_records()
        argv = rec["argv"]
        self.assertEqual(argv[:8], ["-p", "--input-format", "stream-json", "--output-format",
                                    "stream-json", "--verbose", "--include-partial-messages",
                                    "--tools"])
        self.assertEqual(flag_value(argv, "--tools"), "")
        self.assertEqual(flag_value(argv, "--setting-sources"), "")
        self.assertIn("--strict-mcp-config", argv)
        self.assertEqual(flag_value(argv, "--allowedTools"), "mcp__browser")
        self.assertEqual(flag_value(argv, "--permission-mode"), "dontAsk")
        self.assertEqual(flag_value(argv, "--model"), "opus")
        self.assertNotIn("--resume", argv)
        prompt = flag_value(argv, "--append-system-prompt")
        self.assertIn("mcp__browser__", prompt)
        expected = doc_block("SIDEBAR_SYSTEM_PROMPT")
        if expected is not None:
            self.assertEqual(prompt, expected)

        server = json.loads(flag_value(argv, "--mcp-config"))["mcpServers"]["browser"]
        self.assertEqual(server["type"], "stdio")
        self.assertTrue(os.path.isabs(server["command"]))
        self.assertTrue(os.access(server["command"], os.X_OK))
        self.assertEqual(server["args"], [os.path.realpath(SCRIPT), "mcp"])
        self.assertEqual(server["env"], {"FFCLAUDE_SCOPE": "sidebar", "FFCLAUDE_SOCKET": self.sock,
                                         "FFCLAUDE_CHAT": "c1"})

        self.assertEqual(rec["cwd"], os.path.join(self.sb.data, "ffclaude", "sidebar-workdir"))
        self.assertEqual(rec["path"].split(os.pathsep)[0], self.extra_bin)
        with open(self.sb.input_log) as f:
            self.assertEqual(json.loads(f.readline()), {"type": "user", "message": {
                "role": "user", "content": [{"type": "text", "text": "hello there"}]}})
        self.assertTrue(all(m["chatId"] == "c1" for m in msgs))

        # a chat without a model gets no --model flag
        self.turn("c2", "hi")
        self.assertNotIn("--model", self.sb.argv_records()[1]["argv"])

    def test_events_are_sanitised(self):
        msgs = self.turn("c1", "look")
        events = [m["event"] for m in msgs if m["type"] == "chat_event"]
        self.assertEqual([e["type"] for e in events], ["system", "stream_event", "assistant", "user", "result"])
        self.assertTrue(events[0]["session_id"].startswith("sess-"))
        self.assertEqual(events[1]["event"]["delta"]["text"], "echo: look")
        image = events[2]["message"]["content"][1]
        self.assertEqual(image, {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                                             "data": "[image omitted]"}})
        tool_image = events[3]["message"]["content"][0]["content"][1]
        self.assertEqual(tool_image, {"type": "image", "data": "[image omitted]", "mimeType": "image/png"})

        events = [m["event"] for m in self.turn("c1", "LONG") if m["type"] == "chat_event"]
        text = events[2]["message"]["content"][0]["text"]
        self.assertTrue(text.startswith("x" * 20000))
        self.assertLess(len(text), 20100)

        events = [m["event"] for m in self.turn("c1", "HUGE") if m["type"] == "chat_event"]
        self.assertEqual(events[2], {"type": "ffclaude_truncated", "original_type": "assistant"})
        self.assertLess(max(self.ext.frame_sizes), FRAME_LIMIT)
        self.assertEqual(len(self.sb.argv_records()), 1, "one long-lived process per chat")

    def test_stop_then_resume(self):
        first = self.turn("c1", "one")
        session = self.session_of(first)
        pid = self.sb.argv_records()[0]["pid"]
        self.ext.send({"type": "chat_stop", "chatId": "c1"})
        exit_msg = self.wait_chat(is_exit)[-1]
        self.assertEqual(exit_msg["chatId"], "c1")
        self.assertEqual(exit_msg["code"], 130)
        self.assertIsNone(exit_msg["signal"])
        self.assertIn("fake-claude started", exit_msg["stderr"])
        self.assertTrue(pid_gone(pid))

        second = self.turn("c1", "two")
        records = self.sb.argv_records()
        self.assertEqual(len(records), 2)
        self.assertEqual(flag_value(records[1]["argv"], "--resume"), session)
        self.assertEqual(self.session_of(second), session)

        # the id the extension sends wins over the tracked one
        self.ext.send({"type": "chat_stop", "chatId": "c1"})
        self.wait_chat(is_exit)
        self.turn("c1", "three", session_id="explicit-session-1")
        self.assertEqual(flag_value(self.sb.argv_records()[2]["argv"], "--resume"), "explicit-session-1")

    def test_stop_escalates_to_sigterm(self):
        self.turn("c1", "IGNORE_SIGINT please")
        started = time.monotonic()
        self.ext.send({"type": "chat_stop", "chatId": "c1"})
        exit_msg = self.wait_chat(is_exit)[-1]
        self.assertGreaterEqual(time.monotonic() - started, 2.5)
        self.assertIsNone(exit_msg["code"])
        self.assertEqual(exit_msg["signal"], "SIGTERM")

    def test_send_right_after_stop_waits_and_resumes(self):
        session = self.session_of(self.turn("c1", "one"))
        self.ext.send({"type": "chat_stop", "chatId": "c1"})
        self.chat_send("c1", "two")
        msgs = self.wait_chat(is_result)
        kinds = [m["type"] for m in msgs]
        self.assertEqual(kinds[0], "chat_exit")
        self.assertEqual(flag_value(self.sb.argv_records()[1]["argv"], "--resume"), session)

    def test_model_switch_restarts_with_resume(self):
        session = self.session_of(self.turn("c1", "one", model="opus"))
        msgs = self.turn("c1", "two", model="sonnet")
        self.assertNotIn("chat_exit", [m["type"] for m in msgs])
        records = self.sb.argv_records()
        self.assertEqual(len(records), 2)
        self.assertEqual(flag_value(records[1]["argv"], "--model"), "sonnet")
        self.assertEqual(flag_value(records[1]["argv"], "--resume"), session)
        self.assertTrue(pid_gone(records[0]["pid"]))

    def test_close_kills_and_forgets(self):
        self.turn("c1", "one")
        pid = self.sb.argv_records()[0]["pid"]
        self.ext.send({"type": "chat_close", "chatId": "c1"})
        self.wait_chat(is_exit)
        self.assertTrue(pid_gone(pid))
        self.turn("c1", "again")
        records = self.sb.argv_records()
        self.assertEqual(len(records), 2)
        self.assertNotIn("--resume", records[1]["argv"])

    def test_missing_claude_path(self):
        self.sb.write_config({"claude_path": os.path.join(self.sb.root, "no-such-claude")})
        self.chat_send("c1", "hello")
        msg = self.wait_chat(lambda m: m["type"] == "chat_error")[-1]
        self.assertEqual(msg["chatId"], "c1")
        self.assertIn("install.py", msg["error"])
        self.assertIn("config.json", msg["error"])
        self.assertEqual(self.sb.argv_records(), [])

    def test_claude_not_found_anywhere(self):
        os.unlink(os.path.join(self.sb.config_dir, "config.json"))
        self.chat_send("c1", "hello")
        msg = self.wait_chat(lambda m: m["type"] == "chat_error")[-1]
        self.assertIn("install.py", msg["error"])
        self.assertIn(os.path.join("ffclaude", "config.json"), msg["error"])
        self.assertEqual(self.sb.argv_records(), [])

    def test_invalid_model_is_rejected(self):
        self.chat_send("c1", "hello", model="--dangerously-skip-permissions")
        msg = self.wait_chat(lambda m: m["type"] == "chat_error")[-1]
        self.assertIn("Invalid model", msg["error"])
        self.assertEqual(self.sb.argv_records(), [])

    def test_browser_disconnect_kills_chats_and_exits(self):
        self.turn("c1", "one")
        pid = self.sb.argv_records()[0]["pid"]
        started = time.monotonic()
        self.assertEqual(self.ext.close(), 0)
        self.assertLess(time.monotonic() - started, 8)
        self.assertTrue(pid_gone(pid))
        self.assertFalse(os.path.exists(self.sock))


class IdleChatTests(BridgeTestCase):
    def test_idle_process_is_stopped(self):
        sb = self.sb
        fake = sb.write_fake_claude()
        sb.write_config({"claude_path": fake})
        ext = self.start_host(extra_env={"FFCLAUDE_IDLE_TIMEOUT": "1"})
        ext.hello()
        ext.send({"type": "chat_send", "chatId": "idle", "sessionId": None, "model": None,
                  "prompt": "hi"})
        kinds = []
        deadline = time.monotonic() + TIMEOUT
        while time.monotonic() < deadline:
            msg = ext.chat_q.get(timeout=TIMEOUT)
            kinds.append(msg["type"])
            if msg["type"] == "chat_exit":
                break
        self.assertEqual(kinds[-1], "chat_exit")
        self.assertTrue(pid_gone(sb.argv_records()[0]["pid"]))


if __name__ == "__main__":
    unittest.main()
