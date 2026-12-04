"""Dev-only, fixed-purpose BgDesk broker for the LORD synthetic fixture.

Protocol: one JSON object per stdin line; one JSON object per stdout line.
The only accepted operations are open, observe, focus, type, confirm, and close. This process
never accepts executable paths, coordinates, keys, or other model-supplied data.
"""

from __future__ import annotations

import base64
import ctypes
import hashlib
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import traceback
from ctypes import wintypes
from pathlib import Path

from PIL import Image


ROOT = Path(os.environ["LOCALAPPDATA"]) / "LORD" / "poc"
BGDESK_DIR = (ROOT / "BgDesk-2.0.0").resolve(strict=True)
BGDESK = (BGDESK_DIR / "bgdesk.exe").resolve(strict=True)
EVIDENCE = (ROOT / "phase1-evidence-55101e68ad094f50bf3305e53086059e").resolve(strict=True)
FIXTURE_DIR = (EVIDENCE / "successful-logon-afde786dec2a43c39da978c28c62591d").resolve(strict=True)
FIXTURE = (FIXTURE_DIR / "MarkerForm.exe").resolve(strict=True)
FIXTURE_HASH = "8af16ea0964811f907ba348d7cdfac5ea13f1c717c7a536ddb3ffbef5e25478e"
BGDESK_HASH = "c50403136310f31f1bf16a2b793107e84029bd5ef3ccdd69e32092303de785c6"
FIXTURE_TITLE = "LORD PoC - synthetic GUI"
FIXTURE_PROCESS = "MarkerForm"
MAX_LINE = 16 * 1024
MAX_PROVIDER_LINE = 14 * 1024 * 1024
MAX_IMAGE_BYTES = 10 * 1024 * 1024
IDLE_SECONDS = 30
RUN_SECONDS = 240
_kernel = ctypes.WinDLL("kernel32", use_last_error=True)
_kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_kernel.OpenProcess.restype = wintypes.HANDLE
_kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
_kernel.QueryFullProcessImageNameW.restype = wintypes.BOOL
_kernel.GetProcessTimes.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME)]
_kernel.GetProcessTimes.restype = wintypes.BOOL
_kernel.ProcessIdToSessionId.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
_kernel.ProcessIdToSessionId.restype = wintypes.BOOL
_kernel.CloseHandle.argtypes = [wintypes.HANDLE]


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def _win_process(pid: int) -> dict:
    """Return exact executable, process creation stamp and session; fail closed."""
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    h = _kernel.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        error = ctypes.get_last_error()
        if error in (87, 1168):
            raise ProcessLookupError("process has exited")
        raise RuntimeError("process identity unavailable")
    try:
        buf = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(buf))
        if not _kernel.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            raise RuntimeError("process image unavailable")
        creation = wintypes.FILETIME()
        exit_time = wintypes.FILETIME()
        kernel_time = wintypes.FILETIME()
        user_time = wintypes.FILETIME()
        if not _kernel.GetProcessTimes(h, ctypes.byref(creation), ctypes.byref(exit_time), ctypes.byref(kernel_time), ctypes.byref(user_time)):
            raise RuntimeError("process stamp unavailable")
        session = wintypes.DWORD()
        if not _kernel.ProcessIdToSessionId(pid, ctypes.byref(session)):
            raise RuntimeError("process session unavailable")
        stamp = (creation.dwHighDateTime << 32) | creation.dwLowDateTime
        return {"path": Path(buf.value).resolve(strict=True), "stamp": stamp, "session": session.value}
    finally:
        _kernel.CloseHandle(h)


def _tool_result(result: dict) -> dict:
    if result.get("isError"):
        raise RuntimeError("fixed backend operation rejected")
    content = result.get("content")
    if not isinstance(content, list) or not content or not isinstance(content[0], dict):
        raise RuntimeError("backend response invalid")
    return content[0]


class Broker:
    def __init__(self, host_pid: int):
        if os.name != "nt" or host_pid <= 0:
            raise RuntimeError("Windows host binding required")
        self.started = time.monotonic()
        self.deadline = self.started + RUN_SECONDS
        if BGDESK.parent != BGDESK_DIR or FIXTURE.parent != FIXTURE_DIR:
            raise RuntimeError("pinned path mismatch")
        if _sha256(BGDESK) != BGDESK_HASH or _sha256(FIXTURE) != FIXTURE_HASH:
            raise RuntimeError("pinned executable digest mismatch")
        self.host_pid = host_pid
        self.host_identity = _win_process(host_pid)
        if self.host_identity["path"].parent != BGDESK_DIR or self.host_identity["path"].name.lower() != "bgdeskw.exe":
            raise RuntimeError("host executable mismatch")
        self.fixture_hwnd = None
        self.fixture_handle = None
        self.fixture_pid = None
        self.fixture_identity = None
        self.child = None
        self.responses = queue.Queue()
        self.seq = 0
        self.opened = False
        self.marked = False
        self.focused = False
        self.typed = False
        self.before_seen = False
        self.after_seen = False
        self.image_bytes = 0
        self.release_ack = False
        self.release_attempted = False
        self.closed = False

    def _host_ok(self):
        if time.monotonic() >= self.deadline:
            raise RuntimeError("broker deadline expired")
        current = _win_process(self.host_pid)
        if current != self.host_identity:
            raise RuntimeError("bound host identity changed")
        status = subprocess.run(
            [str(BGDESK), "status"], capture_output=True, text=True,
            timeout=4, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), check=True,
        )
        state = json.loads(status.stdout)
        if not (state.get("hostAlive") is True and state.get("agentReachable") is True
                and isinstance(state.get("host"), dict) and state["host"].get("state") == "logged-in"):
            raise RuntimeError("dedicated backend is not ready")
        if state["host"].get("pid") != self.host_pid:
            raise RuntimeError("status host PID mismatch")
        return current

    def _read_mcp(self):
        line = self.responses.get(timeout=min(IDLE_SECONDS, max(0.1, self.deadline - time.monotonic())))
        value = json.loads(line)
        if value.get("id") != self.seq or "result" not in value:
            raise RuntimeError("backend protocol mismatch")
        if value.get("error"):
            raise RuntimeError("backend RPC rejected")
        return value["result"]

    def _rpc(self, method, params):
        self.seq += 1
        self.child.stdin.write((json.dumps({"jsonrpc": "2.0", "id": self.seq, "method": method, "params": params}, separators=(",", ":")) + "\n").encode())
        self.child.stdin.flush()
        return self._read_mcp()

    def _tool(self, name, args=None, check_host=True):
        if not self.opened or self.closed or (self.marked and name in {"click", "type", "key", "launch"}):
            raise RuntimeError("broker operation denied")
        if check_host:
            self._host_ok()
        return _tool_result(self._rpc("tools/call", {"name": name, "arguments": args or {}}))

    def _windows(self):
        raw = self._tool("list_windows").get("text")
        rows = json.loads(raw)
        if not isinstance(rows, list):
            raise RuntimeError("window list invalid")
        return rows

    def _target(self):
        rows = self._windows()
        if len(rows) != 1:
            raise RuntimeError("unexpected window set")
        row = rows[0]
        if row.get("title") != FIXTURE_TITLE or row.get("process") != FIXTURE_PROCESS:
            raise RuntimeError("synthetic fixture window mismatch")
        try:
            rect = tuple(int(x) for x in row["rect"])
        except (KeyError, TypeError, ValueError):
            raise RuntimeError("fixture window identity unavailable") from None
        if len(rect) != 4 or not (0 <= rect[0] < rect[2] and 0 <= rect[1] < rect[3]):
            raise RuntimeError("fixture window binding mismatch")
        hwnd=row.get("hwnd")
        if type(hwnd) is not int or hwnd<=0 or (self.fixture_hwnd is not None and self.fixture_hwnd!=hwnd):
            raise RuntimeError("fixture window changed")
        self.fixture_hwnd=hwnd
        identity = _win_process(self.fixture_pid)
        if identity != self.fixture_identity or identity["path"] != FIXTURE or identity["session"] == self.host_identity["session"]:
            raise RuntimeError("fixture process binding mismatch")
        return rect

    def open(self):
        self._host_ok()
        self.child = subprocess.Popen(
            [str(BGDESK), "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        threading.Thread(target=self._pump, daemon=True).start()
        self._rpc("initialize", {"protocolVersion": "2025-06-18", "clientInfo": {"name": "LORD-trusted-synthetic-fixture", "version": "1"}})
        self.opened = True
        ping=json.loads(subprocess.check_output([str(BGDESK),"call","ping"],timeout=4,creationflags=subprocess.CREATE_NO_WINDOW))
        if ping.get("ok") is not True or ping.get("layers")!=[]:
            raise RuntimeError("backend is not empty")
        launch = self._tool("launch", {"command": str(FIXTURE), "cwd": str(FIXTURE_DIR)})
        match = re.search(r"\bpid\s+(\d+)\b", str(launch.get("text", "")), re.IGNORECASE)
        if not match:
            raise RuntimeError("fixed fixture launch receipt missing")
        self.fixture_pid = int(match.group(1))
        self.fixture_handle=_kernel.OpenProcess(0x100000|0x1000, False,self.fixture_pid)
        if not self.fixture_handle:
            raise RuntimeError("cannot track fixture exit")
        self.fixture_identity = _win_process(self.fixture_pid)
        if self.fixture_identity["path"] != FIXTURE or self.fixture_identity["session"] == self.host_identity["session"]:
            raise RuntimeError("fixture process session mismatch")
        deadline=time.monotonic()+3
        while not self._windows() and time.monotonic()<deadline:
            time.sleep(.1)
        self._target()
        return {"ok": True}

    def _pump(self):
        try:
            for line in self.child.stdout:
                if len(line) > MAX_PROVIDER_LINE:
                    break
                self.responses.put(line)
        finally:
            self.responses.put(b"{}")

    def observe(self):
        if not self.opened or self.closed or self.before_seen and (not self.marked or self.after_seen):
            raise RuntimeError("observation count exceeded")
        self._host_ok()
        rect = self._target()
        blob = base64.b64decode(self._tool("screenshot").get("data", ""), validate=True)
        self.image_bytes += len(blob)
        if self.image_bytes > MAX_IMAGE_BYTES:
            raise RuntimeError("image budget exceeded")
        from io import BytesIO
        image = Image.open(BytesIO(blob)).convert("RGB")
        if not (rect[0] < rect[2] <= image.width and rect[1] < rect[3] <= image.height):
            raise RuntimeError("fixture crop outside screenshot")
        crop = image.crop(rect)
        if self._target()!=rect:
            raise RuntimeError("fixture moved during capture")
        marked = sum(1 for px in crop.getdata() if px == (11, 203, 73)) > 100
        if not self.before_seen:
            if marked:
                raise RuntimeError("fixture was not initially empty")
            self.before_seen = True
        else:
            if not self.marked or not marked:
                raise RuntimeError("synthetic success marker missing")
            self.after_seen = True
        out = BytesIO()
        crop.save(out, format="PNG", optimize=False)
        return {"ok": True, "png": base64.b64encode(out.getvalue()).decode("ascii"), "marked": marked}

    def _mark_preflight(self):
        if not self.opened or self.closed or not self.before_seen or self.marked or self.after_seen:
            raise RuntimeError("mark sequence denied")
        self._host_ok()
        return self._target()

    def focus(self):
        if self.focused or self.typed or self.marked:
            raise RuntimeError("focus sequence denied")
        x, y, right, bottom = self._mark_preflight()
        self._tool("click", {"x": int(x + (right - x) * 0.25), "y": int(y + (bottom - y) * 0.36)})
        self.focused = True
        return {"ok": True}

    def type_marker(self):
        if not self.focused or self.typed or self.marked:
            raise RuntimeError("type sequence denied")
        self._mark_preflight()
        self._tool("type", {"text": "BG-01"})
        self.typed = True
        return {"ok": True}

    def confirm(self):
        if not self.typed or self.marked:
            raise RuntimeError("confirm sequence denied")
        self._mark_preflight()
        self._tool("key", {"keys": "Enter"})
        self.marked = True
        return {"ok": True}

    def close(self):
        if not self.opened or self.closed:
            raise RuntimeError("close sequence denied")
        try:
            self._host_ok()
            # Close only this dedicated MCP layer; never issue `down` or stop an
            # unscoped/shared host. The returned acknowledgement is required.
            self.release_attempted = True
            self.release_ack = self._tool("desktop_stop").get("text") == "layer closed"
            if not self.release_ack:
                raise RuntimeError("layer release not acknowledged")
            if not self.fixture_handle or _kernel.WaitForSingleObject(wintypes.HANDLE(self.fixture_handle),5000)!=0:
                raise RuntimeError("fixture exit unconfirmed")
            # The parent independently checks that ping reports no remaining layer.
            self.closed = True
            return {"ok": True}
        finally:
            self._cleanup()

    def _cleanup(self):
        if self.fixture_handle:
            _kernel.CloseHandle(self.fixture_handle)
            self.fixture_handle=None
        if self.child is not None:
            if self.opened and not self.closed and not self.release_attempted:
                try:
                    self._host_ok()
                    self.release_attempted = True
                    self.release_ack = self._tool("desktop_stop").get("text") == "layer closed"
                except Exception:
                    pass
            try:
                if self.child.stdin and not self.child.stdin.closed:
                    self.child.stdin.close()
                self.child.wait(timeout=2)
            except Exception:
                try:
                    self.child.kill()
                    self.child.wait(timeout=2)
                except Exception:
                    pass


def main():
    if len(sys.argv) != 3 or sys.argv[1] != "--host-pid":
        raise RuntimeError("parent must bind --host-pid")
    broker = Broker(int(sys.argv[2]))
    incoming = queue.Queue()
    def input_pump():
        try:
            for line in sys.stdin.buffer:
                incoming.put(line)
        finally:
            incoming.put(None)
    threading.Thread(target=input_pump, daemon=True).start()
    try:
        while True:
            try:
                raw = incoming.get(timeout=IDLE_SECONDS)
            except queue.Empty:
                raise RuntimeError("broker idle timeout")
            if raw is None:
                break
            if len(raw) > MAX_LINE:
                raise RuntimeError("request too large")
            request = json.loads(raw)
            if not isinstance(request, dict) or set(request) != {"op"}:
                response = {"ok": False, "error": "invalid request"}
            else:
                op = request["op"]
                try:
                    if op == "open":
                        response = broker.open()
                    elif op == "observe":
                        response = broker.observe()
                    elif op == "mark":
                        response = {"ok": False, "error": "operation denied"}
                    elif op == "focus":
                        response = broker.focus()
                    elif op == "type":
                        response = broker.type_marker()
                    elif op == "confirm":
                        response = broker.confirm()
                    elif op == "close":
                        response = broker.close()
                    else:
                        response = {"ok": False, "error": "operation denied"}
                except Exception as exc:
                    frames=[f for f in traceback.extract_tb(exc.__traceback__) if f.filename==__file__]
                    location=frames[-1].lineno if frames else 0
                    response={"ok":False,"error":"broker verification failed","location":location,"kind":type(exc).__name__}
            sys.stdout.write(json.dumps(response, separators=(",", ":")) + "\n")
            sys.stdout.flush()
            if request.get("op") == "close":
                break
    finally:
        broker._cleanup()


if __name__ == "__main__":
    main()
