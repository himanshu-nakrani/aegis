"""Accessible, integrity-verified staging for unprivileged Code-node workers.

Only pinned WASI runtime files, the trusted worker, and installed Wasmtime
package are staged. No Aegis modules, environment, credentials or data leave
the checkout. Staged directories are root-owned and not writable by nobody.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import shutil
import stat
import tempfile
import threading
from pathlib import Path

_LOCK = threading.Lock()
_CACHE: dict[str, tuple[Path, Path, Path, Path]] = {}
_STAGING_ROOT = Path("/var/tmp" if os.name == "posix" else tempfile.gettempdir()) / "aegis-code-runtime"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def accessible_runtime(module_path: Path, stdlib_dir: Path) -> tuple[Path, Path, Path, Path]:
    """Return trusted worker/package/runtime paths traversable by nobody."""
    if os.name != "posix" or os.geteuid() != 0:
        package = Path(importlib.util.find_spec("wasmtime").origin).parent.parent
        return Path(__file__).with_name("code_sandbox_worker.py"), package, module_path, stdlib_dir
    sources = {
        "sandbox_worker.py": Path(__file__).with_name("code_sandbox_worker.py"),
        "manifest.json": module_path.parent / "manifest.json",
        "python.wasm": module_path.parent / "python.wasm",
        "python.cwasm": module_path,
    }
    manifest = json.loads((module_path.parent / "manifest.json").read_text())
    for name in manifest["files"]:
        if name.startswith("lib/"):
            sources[name] = module_path.parent / name
    spec = importlib.util.find_spec("wasmtime")
    if spec is None or spec.origin is None:
        raise ValueError("Code sandbox requires the wasmtime dependency")
    package = Path(spec.origin).parent
    for path in package.rglob("*"):
        if not path.is_file() or "__pycache__" in path.parts:
            continue
        if path.suffix == ".py" or path.name == "_libwasmtime.so":
            sources[f"native/wasmtime/{path.relative_to(package).as_posix()}"] = path
    fingerprint = hashlib.sha256()
    digests = {}
    for name, source in sorted(sources.items()):
        if not source.is_file() or source.is_symlink():
            raise ValueError("Code sandbox staging source is not a regular file")
        digest = _sha256(source)
        digests[name] = digest
        fingerprint.update(name.encode() + b"\0" + digest.encode() + b"\0")
    key = fingerprint.hexdigest()
    cached = _CACHE.get(key)
    if cached:
        return cached
    with _LOCK:
        if key in _CACHE:
            return _CACHE[key]
        if _STAGING_ROOT.exists():
            if _STAGING_ROOT.is_symlink() or not _STAGING_ROOT.is_dir() or _STAGING_ROOT.stat().st_uid != 0:
                raise ValueError("Code sandbox staging has unsafe ownership")
        else:
            _STAGING_ROOT.mkdir(mode=0o755)
        _STAGING_ROOT.chmod(0o755)
        destination = _STAGING_ROOT / key
        if destination.exists():
            if destination.is_symlink() or not destination.is_dir() or destination.stat().st_uid != 0:
                raise ValueError("Code sandbox staging has unsafe ownership")
            marker = destination / ".verified"
            if marker.is_symlink() or not marker.is_file() or marker.read_text() != key + "\n":
                raise ValueError("Code sandbox staging requires reprovisioning")
            for path in destination.rglob("*"):
                info = path.lstat()
                if stat.S_IFMT(info.st_mode) not in (stat.S_IFDIR, stat.S_IFREG) or info.st_uid != 0:
                    raise ValueError("Code sandbox staging has unsafe files")
            files = {path.relative_to(destination).as_posix(): path for path in destination.rglob("*") if path.is_file()}
            if files.keys() != {*digests, ".verified"}:
                raise ValueError("Code sandbox staging contains undeclared or incomplete files")
            for name, expected in digests.items():
                target = destination / name
                if _sha256(target) != expected:
                    raise ValueError("Code sandbox staging failed integrity verification")
        else:
            staging = Path(tempfile.mkdtemp(prefix=".staging-", dir=_STAGING_ROOT))
            try:
                for name, source in sources.items():
                    target = staging / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(source.read_bytes())
                    target.chmod(0o444)
                    if _sha256(target) != digests[name]:
                        raise ValueError("Code sandbox staging failed integrity verification")
                (staging / ".verified").write_text(key + "\n")
                (staging / ".verified").chmod(0o444)
                for directory in [staging, *(p for p in staging.rglob("*") if p.is_dir())]:
                    directory.chmod(0o755)
                staging.rename(destination)
            except Exception:
                shutil.rmtree(staging, ignore_errors=True)
                raise
        result = (destination / "sandbox_worker.py", destination / "native", destination / "python.cwasm", destination / "lib")
        _CACHE[key] = result
        return result
