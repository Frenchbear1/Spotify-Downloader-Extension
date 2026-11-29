"""
Crate launcher — a tiny "native messaging host" that Chrome is allowed to run
when the Crate extension asks. It lets the dashboard buttons start the helper,
update yt-dlp, and turn "start with Windows" on/off, so you never have to open
the .bat/.vbs files yourself after the first setup.

Chrome talks to it over stdin/stdout: each message is a 4-byte length + JSON.
"""

import json
import os
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
HELPER = HERE / "crate_helper.py"
PORT = int(os.environ.get("CRATE_PORT", "8765"))
STARTUP_DIR = Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
STARTUP_FILE = STARTUP_DIR / "Crate helper.vbs"
LOG = Path(os.environ.get("APPDATA") or Path.home()) / "Crate" / "launcher.log"

# Windows process flags
DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = 0x08000000


def log(msg):
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(time.strftime("[%Y-%m-%d %H:%M:%S] ") + msg + "\n")
    except Exception:
        pass


# ---- native messaging framing ----------------------------------------------
def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    n = struct.unpack("<I", raw)[0]
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))


def send_message(obj):
    data = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


# ---- helpers ------------------------------------------------------------------
def pythonw():
    exe = Path(sys.executable)
    w = exe.with_name("pythonw.exe")
    return str(w if w.exists() else exe)


def helper_running():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/status", timeout=1.5) as r:
            return r.status == 200
    except Exception:
        return False


def spawn_detached(args, cwd):
    """Start a process that keeps running after Chrome closes this launcher."""
    flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
    common = dict(cwd=str(cwd), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                  stderr=subprocess.DEVNULL, close_fds=True)
    try:
        subprocess.Popen(args, creationflags=flags | CREATE_BREAKAWAY_FROM_JOB, **common)
        return "breakaway"
    except OSError:
        pass
    # Chrome's job object may forbid breakaway; let Windows Explorer launch it instead,
    # which puts the helper outside Chrome's process tree.
    vbs = HERE / "start-hidden.vbs"
    subprocess.Popen(["explorer.exe", str(vbs)], **common)
    return "explorer"


def start_helper():
    if helper_running():
        return {"ok": True, "already": True}
    how = spawn_detached([pythonw(), str(HELPER)], HERE)
    for _ in range(40):  # up to ~10 s for first start (imports can be slow)
        time.sleep(0.25)
        if helper_running():
            log(f"Helper started ({how})")
            return {"ok": True, "started": True}
    log(f"Helper didn't answer after start ({how})")
    return {"ok": False, "error": "The helper didn't start. Open start.bat in the helper folder to see why."}


def update_tools():
    log_path = LOG.with_name("update.log")
    cmd = (f'"{sys.executable}" -m pip install --upgrade "yt-dlp[default]" ytmusicapi mutagen pillow '
           f'> "{log_path}" 2>&1')
    spawn_detached(["cmd.exe", "/c", cmd], HERE)
    return {"ok": True, "log": str(log_path)}


def set_startup(enabled):
    if enabled:
        STARTUP_DIR.mkdir(parents=True, exist_ok=True)
        STARTUP_FILE.write_text(
            "' Starts the Crate helper in the background when you sign in to Windows.\r\n"
            'Set sh = CreateObject("WScript.Shell")\r\n'
            f'sh.CurrentDirectory = "{HERE}"\r\n'
            f'sh.Run """{pythonw()}"" ""{HELPER}""", 0, False\r\n',
            encoding="utf-8",
        )
    else:
        STARTUP_FILE.unlink(missing_ok=True)
    return {"ok": True, "startup": STARTUP_FILE.exists()}


def handle(msg):
    cmd = (msg or {}).get("cmd")
    if cmd == "ping":
        return {"ok": True, "folder": str(HERE), "running": helper_running(), "startup": STARTUP_FILE.exists()}
    if cmd == "start":
        return start_helper()
    if cmd == "update":
        return update_tools()
    if cmd == "startup":
        return set_startup(bool(msg.get("enabled")))
    if cmd == "openHelperFolder":
        os.startfile(str(HERE))  # noqa
        return {"ok": True}
    return {"ok": False, "error": f"Unknown command: {cmd}"}


def main():
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    try:
        msg = read_message()
        send_message(handle(msg))
    except Exception as e:
        log(f"Launcher error: {e!r}")
        try:
            send_message({"ok": False, "error": str(e)})
        except Exception:
            pass


if __name__ == "__main__":
    main()
