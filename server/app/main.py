"""Sandboxed code execution for the AI Chat interpreter.

The service is intentionally tiny: it starts a short-lived session, runs Python
or Bash in a fresh directory under strict rlimits, and keeps produced files for
a limited time so the browser can download them later.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import quote

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

# ---------------------------------------------------------------------------
# Configuration (all through env, no secrets in the repository)
# ---------------------------------------------------------------------------

SECRET = os.environ.get("SESSION_SECRET", "").encode() or secrets.token_bytes(32)
UNLOCK_SHA256 = os.environ.get("UNLOCK_SHA256", "").strip().lower()
DATA_DIR = Path(os.environ.get("DATA_DIR", "/tmp/ai-chat-sandbox"))
DATA_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_ORIGINS = [
    o.strip()
    for o in os.environ.get(
        "ALLOWED_ORIGINS",
        "https://parovozvless.github.io,http://localhost:8000,http://localhost:5173,http://127.0.0.1:8000",
    ).split(",")
    if o.strip()
]

SESSION_TTL = 3600
UNLOCK_TTL = 30 * 24 * 3600
FILE_TTL_ANON = 24 * 3600
FILE_TTL_UNLOCKED = 7 * 24 * 3600

LIMITS = {
    # 5× the original free plan (10 runs/day, 60 s, 400 MB, 256 KB, 50 MB,
    # 60 files). The browser quota in js/sandbox.js must stay in sync with
    # exec_per_day; the server additionally enforces it by X-Client-Id.
    "anon": {
        "exec_per_day": 50,
        "timeout": 300,
        "memory_mb": 2048,
        "output_kb": 1280,
        "file_mb": 500,
        "output_total_mb": 2048,
        "files": 500,
        "input_file_mb": 500,
        "input_total_mb": 2048,
        "steps": 60,
    },
    "unlocked": {
        "exec_per_day": 1000,
        "timeout": 600,
        "memory_mb": 4096,
        "output_kb": 4096,
        "file_mb": 1024,
        "output_total_mb": 4096,
        "files": 1000,
        "input_file_mb": 1024,
        "input_total_mb": 4096,
        "steps": 200,
    },
}

GLOBAL_EXEC_PER_DAY = int(os.environ.get("GLOBAL_EXEC_PER_DAY", "100000"))
MAX_INPUT_FILES = 500
TOTAL_MEMORY_MB = int(os.environ.get("TOTAL_MEMORY_MB", "8192"))

app = FastAPI(title="AI Chat Sandbox", version="1.0.0", docs_url=None, redoc_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_origin_regex=r"https://.*\.github\.io|http://(localhost|127\.0\.0\.1)(:\d+)?",
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-RateLimit-Remaining"],
    max_age=86400,
)


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def b64e(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def b64d(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"), validate=False)


def sign(payload: Dict[str, Any]) -> str:
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
    mac = hmac.new(SECRET, body, hashlib.sha256).digest()
    return b64e(body) + "." + b64e(mac)


def verify(token: str) -> Optional[Dict[str, Any]]:
    try:
        body_b64, mac_b64 = token.split(".", 1)
        body = b64d(body_b64)
        mac = b64d(mac_b64)
        if not hmac.compare_digest(mac, hmac.new(SECRET, body, hashlib.sha256).digest()):
            return None
        data = json.loads(body)
        if not isinstance(data, dict):
            return None
        if float(data.get("exp", 0)) < time.time():
            return None
        return data
    except Exception:
        return None


def client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    if fwd:
        return fwd.split(",")[0].strip()[:64]
    return (request.client.host if request.client else "unknown")[:64]


CLIENT_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")


def client_key(request: Request) -> str:
    """Quota bucket: a random per-browser id when present, otherwise the IP."""
    cid = request.headers.get("x-client-id", "").strip()
    if cid and CLIENT_RE.match(cid):
        return "client:" + cid
    return "ip:" + client_ip(request)


def today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


class Counter:
    """In-memory daily counters. One process per app instance is enough.

    Quota is consumed only after a run actually gets an execution slot, so a
    busy sandbox (429) or a rejected request never burns the user's day.
    """

    def __init__(self) -> None:
        self._day = today()
        self._global = 0
        self._by_key: Dict[str, int] = {}
        self._unlock_by_ip: Dict[str, List[float]] = {}
        self._lock = threading.Lock()

    def _roll(self) -> None:
        if self._day != today():
            self._day = today()
            self._global = 0
            self._by_key.clear()

    def exec_count(self, key: str) -> int:
        with self._lock:
            self._roll()
            return self._by_key.get(key, 0)

    def global_count(self) -> int:
        with self._lock:
            self._roll()
            return self._global

    def reserve_exec(self, key: str, day_limit: int, global_limit: int) -> bool:
        """Atomically checks limits and consumes one run."""
        with self._lock:
            self._roll()
            if self._global >= global_limit:
                return False
            used = self._by_key.get(key, 0)
            if used >= day_limit:
                return False
            self._global += 1
            self._by_key[key] = used + 1
            return True

    def unlock_attempts(self, ip: str) -> int:
        """Successful/failed unlock attempts during the last hour."""
        now = time.time()
        with self._lock:
            attempts = [t for t in self._unlock_by_ip.get(ip, []) if now - t < 3600]
            if attempts:
                self._unlock_by_ip[ip] = attempts
            else:
                self._unlock_by_ip.pop(ip, None)
            return len(attempts)

    def add_unlock_attempt(self, ip: str) -> None:
        now = time.time()
        with self._lock:
            attempts = [t for t in self._unlock_by_ip.get(ip, []) if now - t < 3600]
            attempts.append(now)
            self._unlock_by_ip[ip] = attempts


counter = Counter()
# The free plan gives the whole container 512 MB: run only a couple of jobs at once.
EXEC_SLOTS = threading.BoundedSemaphore(int(os.environ.get("MAX_CONCURRENT_EXEC", "2")))
_network_prefix: Optional[List[str]] = None
_network_checked = False


def network_prefix() -> Optional[List[str]]:
    """Returns an `unshare` prefix that gives every run an empty network namespace.

    Unprivileged user namespaces (`-Urn`) work on most modern kernels and inside
    plain Docker containers; a bare `-n` needs CAP_SYS_ADMIN. When neither works
    the sandbox still runs, but `/v1/health` reports `networkIsolated: false`.
    """
    global _network_prefix, _network_checked
    if _network_checked:
        return _network_prefix
    _network_checked = True
    for args in (["unshare", "-Urn", "--"], ["unshare", "-rn", "--"], ["unshare", "-n", "--"]):
        try:
            res = subprocess.run(
                args + ["true"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
            )
            if res.returncode == 0:
                _network_prefix = args
                break
        except Exception:
            continue
    return _network_prefix


def can_isolate_network() -> bool:
    return network_prefix() is not None


def limit_resources(memory_mb: int, cpu_seconds: int, file_mb: int = 64) -> None:
    import resource

    def _apply() -> None:
        mem = memory_mb * 1024 * 1024
        max_file = max(1, file_mb) * 1024 * 1024
        try:
            resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
        except Exception:
            pass
        try:
            resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds + 1))
        except Exception:
            pass
        # Keep in sync with LIMITS["file_mb"]: the old hardcoded 64 MB made
        # the advertised 500 MB file limit impossible to reach.
        try:
            resource.setrlimit(resource.RLIMIT_FSIZE, (max_file, max_file))
        except Exception:
            pass
        try:
            resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))
        except Exception:
            pass
        try:
            resource.setrlimit(resource.RLIMIT_NPROC, (64, 64))
        except Exception:
            pass

    return _apply


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------


class SessionIn(BaseModel):
    client: str = Field(default="web", max_length=40)


class UnlockIn(BaseModel):
    code: str = Field(min_length=4, max_length=200)


class InFile(BaseModel):
    name: str = Field(max_length=200)
    b64: str = ""


class ExecIn(BaseModel):
    code: str = Field(max_length=200_000)
    lang: str = Field(default="python", max_length=20)
    timeout: int = Field(default=0, ge=0, le=600)
    files: List[InFile] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------


def session_from(authorization: Optional[str], x_unlock: Optional[str]) -> Dict[str, Any]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Нужна сессия песочницы")
    data = verify(authorization.split(" ", 1)[1].strip())
    if not data or data.get("kind") != "session":
        raise HTTPException(status_code=401, detail="Сессия истекла — обновите страницу")
    if x_unlock:
        un = verify(x_unlock)
        if un and un.get("kind") == "unlock":
            data["unlocked"] = True
    return data


def limits_for(data: Dict[str, Any]) -> Dict[str, int]:
    return LIMITS["unlocked" if data.get("unlocked") else "anon"]


# ---------------------------------------------------------------------------
# Files
# ---------------------------------------------------------------------------


def safe_name(name: str) -> str:
    name = str(name or "").replace("\\", "/").strip("/")
    name = re.sub(r"(^|/)\.\.(/|$)", "", name)
    name = re.sub(r"[^\w.\- /()\[\]]+", "_", name, flags=re.UNICODE)
    return name[:180] or "file.bin"


def write_inputs(root: Path, files: Iterable[InFile], max_file_mb: int, max_total_mb: int) -> None:
    total = 0
    file_limit = max_file_mb * 1024 * 1024
    total_limit = max_total_mb * 1024 * 1024
    for i, f in enumerate(files):
        if i >= MAX_INPUT_FILES:
            break
        name = safe_name(f.name)
        try:
            raw = b64d(f.b64)
        except Exception:
            continue
        if len(raw) > file_limit:
            continue
        total += len(raw)
        if total > total_limit:
            break
        dest = root / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)


def collect_outputs(root: Path, max_files: int, max_file_mb: int, max_total_mb: int = 2048, skip: Iterable[str] = ()) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    limit = max_file_mb * 1024 * 1024
    total_limit = max(1, max_total_mb) * 1024 * 1024
    total = 0
    skip = set(skip)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d != "__pycache__"]
        for name in filenames:
            if name.startswith(".") or name in skip:
                continue
            path = Path(dirpath) / name
            try:
                size = path.stat().st_size
            except OSError:
                continue
            rel = str(path.relative_to(root))
            if size > limit or total + size > total_limit:
                continue
            out.append({"name": rel, "size": size})
            total += size
            if len(out) >= max_files:
                return out
    return out


def store_outputs(root: Path, exec_id: str, outputs: List[Dict[str, Any]]) -> None:
    dest = DATA_DIR / exec_id
    if dest.exists():
        shutil.rmtree(dest, ignore_errors=True)
    dest.mkdir(parents=True, exist_ok=True)
    root_resolved = root.resolve()
    for item in outputs:
        rel = str(item.get("name", "")).replace("\\", "/").strip("/")
        if not rel:
            continue
        src = (root_resolved / rel).resolve()
        if root_resolved not in src.parents or not src.is_file():
            continue
        # Keep the folder shape but sanitise each segment for the download URL.
        parts = [safe_name(p) for p in rel.split("/") if p not in ("", ".", "..")]
        if not parts:
            continue
        target = dest.joinpath(*parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target)


def purge_expired() -> None:
    now = time.time()
    for entry in DATA_DIR.iterdir():
        try:
            meta = entry / ".expires"
            expires = float(meta.read_text()) if meta.exists() else entry.stat().st_mtime + FILE_TTL_ANON
            if now > expires:
                shutil.rmtree(entry, ignore_errors=True)
        except Exception:
            continue


# ---------------------------------------------------------------------------
# Execution
# ---------------------------------------------------------------------------


PY_WRAPPER = r'''
import ast, os, sys, traceback
code_path = sys.argv[1]
with open(code_path, "r", encoding="utf-8") as fh:
    source = fh.read()
scope = {"__name__": "__main__", "__file__": "main.py", "__builtins__": __builtins__}
last = None
try:
    tree = ast.parse(source, "main.py", "exec")
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        node = tree.body.pop()
        last = ast.Expression(node.value)
    exec(compile(tree, "main.py", "exec"), scope)
    if last is not None:
        value = eval(compile(last, "main.py", "eval"), scope)
        if value is not None:
            print(repr(value))
except SystemExit:
    pass
except BaseException:
    traceback.print_exc()
    sys.exit(1)
finally:
    try:
        import matplotlib.pyplot as plt
        for i, num in enumerate(plt.get_fignums(), 1):
            try:
                plt.figure(num).savefig("figure-%d.png" % i, dpi=110, bbox_inches="tight")
            except Exception:
                pass
    except Exception:
        pass
'''


def sandbox_identity(exec_id: str) -> Optional[Tuple[int, int]]:
    """A throw-away uid per run when the service itself is root.

    blitz may start the container as root even though the Dockerfile sets USER.
    Dropping to a random unprivileged uid keeps one run away from the server's
    env, /proc and the files of other runs. Without root we simply stay as is.
    """
    if os.geteuid() != 0:
        return None
    uid = 20000 + (int(exec_id[:8], 16) % 20000)
    return uid, uid


def chown_tree(root: Path, uid: int, gid: int) -> None:
    for base, dirs, filenames in os.walk(root):
        try:
            os.chown(base, uid, gid)
        except OSError:
            pass
        for name in dirs + filenames:
            try:
                os.chown(os.path.join(base, name), uid, gid)
            except OSError:
                pass


def run_code(code: str, lang: str, timeout: int, memory_mb: int, files: List[InFile], ttl: int, max_files: int, max_file_mb: int, max_input_mb: int, max_input_total_mb: int, max_output_mb: int = 2048) -> Dict[str, Any]:
    work = Path(tempfile.mkdtemp(prefix="exec-", dir="/tmp"))
    exec_id = secrets.token_hex(16)
    identity = sandbox_identity(exec_id)
    started = time.monotonic()
    stdout = ""
    stderr = ""
    error = ""
    outputs: List[Dict[str, Any]] = []
    code_file = work / ("main.py" if lang != "bash" else "main.sh")
    try:
        write_inputs(work, files, max_input_mb, max_input_total_mb)
        # The browser sandbox exposes the workspace as /mnt/data; the server runs
        # every job in its own temp dir. Rewrite the well-known path so the same
        # model code works on both engines.
        if "/mnt/data" in code:
            code = code.replace("/mnt/data", str(work))
        code_file.write_text(code, encoding="utf-8")
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(work),
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONDONTWRITEBYTECODE": "1",
            "MPLBACKEND": "Agg",
            "MPLCONFIGDIR": str(work / ".mpl"),
            "TZ": "UTC",
        }
        if lang == "bash":
            cmd = ["/bin/bash", "--noprofile", "--norc", str(code_file)]
        else:
            wrapper = work / ".wrapper.py"
            wrapper.write_text(PY_WRAPPER, encoding="utf-8")
            cmd = [sys.executable, "-I", "-B", str(wrapper), str(code_file)]

        preexec = limit_resources(memory_mb, timeout, max_file_mb)
        if identity:
            uid, gid = identity
            os.chmod(work, 0o755)
            chown_tree(work, uid, gid)

            def drop() -> None:
                preexec()
                os.setgroups([])
                os.setresgid(gid, gid, gid)
                os.setresuid(uid, uid, uid)

            preexec_fn = drop
        else:
            preexec_fn = preexec

        prefix = network_prefix()
        if prefix:
            cmd = prefix + cmd

        proc = subprocess.Popen(
            cmd,
            cwd=str(work),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
            preexec_fn=preexec_fn,
        )
        try:
            out_b, err_b = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except Exception:
                proc.kill()
            out_b, err_b = proc.communicate()
            error = f"Выполнение превысило {timeout} с и было остановлено."
        stdout = out_b.decode("utf-8", "replace")
        stderr = err_b.decode("utf-8", "replace")
        if proc.returncode not in (0, None) and not error:
            error = stderr.strip().splitlines()[-1][:600] if stderr.strip() else "Код завершился с ошибкой"
    except Exception as exc:
        error = str(exc)[:600]
        traceback.print_exc()
    finally:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        try:
            outputs = collect_outputs(work, max_files, max_file_mb, max_output_mb, skip=[code_file.name])
        except Exception:
            outputs = []

    try:
        store_outputs(work, exec_id, outputs)
        (DATA_DIR / exec_id / ".expires").write_text(str(time.time() + ttl))
    except Exception:
        traceback.print_exc()
    shutil.rmtree(work, ignore_errors=True)
    return {
        "exec_id": exec_id,
        "stdout": stdout,
        "stderr": stderr,
        "error": error,
        "ms": elapsed_ms,
        "files": outputs,
        "ttl": ttl,
    }


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@app.get("/")
def root() -> Dict[str, Any]:
    return {"name": "AI Chat Sandbox", "docs": "/v1/health"}


@app.get("/v1/health")
def health(request: Request) -> Dict[str, Any]:
    purge_expired()
    return {
        "ok": True,
        "networkIsolated": can_isolate_network(),
        "limits": {
            "anon": LIMITS["anon"],
            "unlocked": LIMITS["unlocked"],
            "globalExecPerDay": GLOBAL_EXEC_PER_DAY,
        },
        "usage": {"globalToday": counter.global_count()},
        "time": datetime.now(timezone.utc).isoformat(),
    }


@app.post("/v1/session")
def new_session(payload: SessionIn, request: Request, x_unlock: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    ip = client_ip(request)
    key = client_key(request)
    unlocked = False
    if x_unlock:
        data = verify(x_unlock)
        if data and data.get("kind") == "unlock":
            unlocked = True
    token = sign({
        "kind": "session",
        "sid": secrets.token_hex(8),
        "ip": ip,
        "unlocked": unlocked,
        "exp": time.time() + SESSION_TTL,
    })
    lim = LIMITS["unlocked" if unlocked else "anon"]
    return {
        "token": token,
        "expiresIn": SESSION_TTL,
        "unlocked": unlocked,
        "limits": {
            **lim,
            "execLeftToday": max(0, lim["exec_per_day"] - counter.exec_count(key)),
        },
    }


@app.post("/v1/unlock")
def unlock(payload: UnlockIn, request: Request) -> Dict[str, Any]:
    ip = client_ip(request)
    if counter.unlock_attempts(ip) >= 5:
        raise HTTPException(status_code=429, detail="Слишком много попыток. Попробуйте через час.")
    counter.add_unlock_attempt(ip)
    if not UNLOCK_SHA256:
        raise HTTPException(status_code=503, detail="Код доступа не настроен на сервере.")
    digest = hashlib.sha256(payload.code.strip().encode()).hexdigest()
    if not hmac.compare_digest(digest, UNLOCK_SHA256):
        time.sleep(0.35)
        raise HTTPException(status_code=403, detail="Код не подошёл.")
    token = sign({"kind": "unlock", "ip": ip, "exp": time.time() + UNLOCK_TTL})
    return {
        "token": token,
        "expiresIn": UNLOCK_TTL,
        "limits": LIMITS["unlocked"],
    }


@app.post("/v1/exec")
def execute(payload: ExecIn, request: Request, authorization: Optional[str] = Header(default=None), x_unlock: Optional[str] = Header(default=None)) -> JSONResponse:
    key = client_key(request)
    session = session_from(authorization, x_unlock)
    lim = limits_for(session)

    if counter.global_count() >= GLOBAL_EXEC_PER_DAY:
        raise HTTPException(status_code=429, detail="Общий дневной лимит песочницы исчерпан. Попробуйте завтра.")

    lang = "bash" if payload.lang.lower() in ("bash", "sh", "shell", "zsh") else "python"
    if lang == "bash" and not session.get("unlocked"):
        raise HTTPException(status_code=403, detail="Shell доступен только с кодом разблокировки.")
    timeout = payload.timeout or lim["timeout"]
    timeout = max(3, min(lim["timeout"], timeout))

    if not EXEC_SLOTS.acquire(timeout=8):
        raise HTTPException(status_code=429, detail="Песочница занята, попробуйте через несколько секунд.")
    used = 0
    try:
        # Consume quota only after the slot is secured. Previously a busy
        # sandbox still burned one of the daily runs.
        if not counter.reserve_exec(key, lim["exec_per_day"], GLOBAL_EXEC_PER_DAY):
            if counter.global_count() >= GLOBAL_EXEC_PER_DAY:
                raise HTTPException(status_code=429, detail="Общий дневной лимит песочницы исчерпан. Попробуйте завтра.")
            raise HTTPException(
                status_code=429,
                detail=f"Дневной лимит расширенных запусков исчерпан ({lim['exec_per_day']} в день). Код разблокировки снимает ограничение.",
            )
        used = counter.exec_count(key)
        ttl = FILE_TTL_UNLOCKED if session.get("unlocked") else FILE_TTL_ANON
        result = run_code(
            payload.code, lang, timeout, lim["memory_mb"], payload.files,
            ttl=ttl, max_files=lim["files"], max_file_mb=lim["file_mb"],
            max_input_mb=lim["input_file_mb"], max_input_total_mb=lim["input_total_mb"],
            max_output_mb=lim.get("output_total_mb", 2048),
        )
    finally:
        EXEC_SLOTS.release()
    exec_id = result.pop("exec_id")
    result["ok"] = not result["error"]
    result["engine"] = "remote"
    result["files"] = [
        {**f, "url": "/v1/files/" + exec_id + "/" + quote(f["name"], safe="/")}
        for f in result["files"]
    ]

    max_out = lim["output_kb"] * 1024
    if len(result["stdout"]) > max_out:
        result["stdout"] = result["stdout"][:max_out] + "\n…[вывод обрезан]"
    if len(result["stderr"]) > max_out:
        result["stderr"] = result["stderr"][:max_out] + "\n…[вывод обрезан]"

    return JSONResponse(result, headers={"X-RateLimit-Remaining": str(max(0, lim["exec_per_day"] - used))})


@app.get("/v1/files/{exec_id}/{name:path}")
def download(exec_id: str, name: str) -> FileResponse:
    if not re.fullmatch(r"[a-f0-9]{32}", exec_id):
        raise HTTPException(status_code=404, detail="Файл не найден")
    root = DATA_DIR / exec_id
    meta = root / ".expires"
    if not root.exists() or not meta.exists():
        raise HTTPException(status_code=404, detail="Файл не найден или срок хранения истёк")
    try:
        if float(meta.read_text()) < time.time():
            shutil.rmtree(root, ignore_errors=True)
            raise HTTPException(status_code=410, detail="Срок хранения файла истёк")
    except ValueError:
        pass
    path = (root / safe_name(name)).resolve()
    if root.resolve() not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail="Файл не найден")
    return FileResponse(path, filename=path.name)


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception) -> JSONResponse:
    traceback.print_exc()
    return JSONResponse({"detail": "Внутренняя ошибка песочницы"}, status_code=500)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8080")))
