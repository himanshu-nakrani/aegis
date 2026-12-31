"""Standalone trusted Wasmtime runner; never import Aegis application modules.

Native Python handles only JSON and the trusted, precompiled WASI interpreter.
Every invocation gets a new VM/store; untrusted Python executes only in that VM.
"""

from __future__ import annotations

import errno
import json
import math
import os
import sys
import tempfile
import threading
from typing import Any


_GUEST_SOURCE = """
import builtins
import json
import sys

class SafeJsonNamespace:
    @staticmethod
    def loads(value, *args, **kwargs):
        return json.loads(value, *args, **kwargs)

    @staticmethod
    def dumps(value, *args, **kwargs):
        return json.dumps(value, *args, **kwargs)

payload = json.load(sys.stdin)
local_vars = payload["locals"]
safe_builtins = {name: getattr(builtins, name) for name in payload["builtins"]}
try:
    exec(payload["code"], {"__builtins__": safe_builtins, "json": SafeJsonNamespace()}, local_vars)
    result = local_vars.get("result")
    if result is None:
        output = payload["node_input"]
    elif isinstance(result, (dict, list)):
        output = json.dumps(result, ensure_ascii=False)
    else:
        output = str(result)
    response = {"status": "ok", "output": output}
except Exception as exc:
    response = {"status": "err", "error": type(exc).__name__ + ": " + str(exc)}
print(json.dumps(response, ensure_ascii=False))
"""


def _configure_process(timeout: float) -> None:
    # CPython may synthesize LC_CTYPE on startup even with execve(env={}).
    os.environ.clear()
    if os.name != "posix":
        return
    import resource

    limits = (
        (resource.RLIMIT_CPU, max(1, math.ceil(timeout) + 1)),
        (resource.RLIMIT_CORE, 0),
        (resource.RLIMIT_FSIZE, 64 * 1024 * 1024),
    )
    for kind, maximum in limits:
        _, hard = resource.getrlimit(kind)
        if hard != resource.RLIM_INFINITY:
            maximum = min(maximum, hard)
        resource.setrlimit(kind, (maximum, maximum))


def _run_wasi(
    module_path: str,
    stdlib_dir: str,
    source: str,
    stdin: str,
    *,
    timeout: float,
    memory_bytes: int,
    fuel: int,
    output_limit: int = 1024 * 1024,
) -> str:
    from wasmtime import Config, Engine, ExitTrap, Linker, Module, Store, Trap, TrapCode, WasiConfig, WasmtimeError

    config = Config()
    config.consume_fuel = True
    config.epoch_interruption = True
    config.parallel_compilation = False

    stdout = bytearray()
    stderr = bytearray()
    output_lock = threading.Lock()
    total_output = 0
    exceeded_output = False
    exit_code: int | None = None
    trap_code: Any = None
    wasm_error: str | None = None

    def drain_pipe(fd: int, target: bytearray, engine: Engine) -> None:
        nonlocal total_output, exceeded_output
        try:
            while True:
                chunk = os.read(fd, 8192)
                if not chunk:
                    break
                with output_lock:
                    if exceeded_output:
                        continue
                    if total_output + len(chunk) > output_limit:
                        exceeded_output = True
                        engine.increment_epoch()
                        continue
                    target.extend(chunk)
                    total_output += len(chunk)
        finally:
            os.close(fd)

    # Use OS pipes via stdout_file/stderr_file rather than stdout_custom/stderr_custom:
    # Wasmtime invokes custom output callbacks/finalizers from Tokio worker threads,
    # which can race with Python interpreter shutdown and abort with a non-unwinding
    # Rust panic. Explicit context managers also ensure all FFI handles are closed
    # before returning or raising.
    with Engine(config) as engine, Linker(engine) as linker:
        linker.define_wasi()
        if os.name == "posix":
            out_r, out_w = os.pipe()
            err_r, err_w = os.pipe()
            out_thread: threading.Thread | None = None
            err_thread: threading.Thread | None = None
            try:
                out_thread = threading.Thread(target=drain_pipe, args=(out_r, stdout, engine), daemon=True)
                out_thread.start()
                out_r = -1
                err_thread = threading.Thread(target=drain_pipe, args=(err_r, stderr, engine), daemon=True)
                err_thread.start()
                err_r = -1
                # TemporaryFile is kernel-cleaned even when the parent hard-kills the worker.
                with Store(engine) as store, tempfile.TemporaryFile(
                    prefix="aegis-code-input-", mode="w+b"
                ) as input_file:
                    store.set_fuel(fuel)
                    store.set_limits(memory_size=memory_bytes, instances=1, memories=1)
                    store.set_epoch_deadline(1)
                    input_file.write(stdin.encode("utf-8"))
                    input_file.seek(0)
                    with WasiConfig() as wasi:
                        # PYTHONHOME bootstraps the read-only stdlib, then is removed before user
                        # source. No host env, argv, stdio or directories are inherited by WASI.
                        wasi.env = [("PYTHONHOME", "/")]
                        wasi.argv = ["/python.wasm", "-B", "-S", "-c", "import os\nos.environ.clear()\n" + source]
                        wasi.stdin_file = f"/dev/fd/{input_file.fileno()}"
                        wasi.stdout_file = f"/dev/fd/{out_w}"
                        wasi.stderr_file = f"/dev/fd/{err_w}"
                        wasi.preopen_dir(stdlib_dir, "/lib", fs_mutable=False)
                        store.set_wasi(wasi)
                    os.close(out_w)
                    out_w = -1
                    os.close(err_w)
                    err_w = -1
                    # Serialized modules contain native machine code. This path is supplied
                    # only by offline provisioning of the pinned interpreter, never a node.
                    with Module.deserialize_file(engine, module_path) as module:
                        watchdog = threading.Timer(timeout, engine.increment_epoch)
                        watchdog.daemon = True
                        watchdog.start()
                        try:
                            instance = linker.instantiate(store, module)
                            instance.exports(store)["_start"](store)
                        except ExitTrap as exc:
                            exit_code = exc.code
                        except Trap as exc:
                            trap_code = exc.trap_code if exc.trap_code is not None else "trap"
                        except WasmtimeError as exc:
                            wasm_error = str(exc)
                        finally:
                            watchdog.cancel()
                            watchdog.join()
            finally:
                for fd in (out_w, err_w, out_r, err_r):
                    if fd >= 0:
                        os.close(fd)
                if out_thread is not None:
                    out_thread.join()
                if err_thread is not None:
                    err_thread.join()
        else:
            def capture(target: bytearray, chunk: bytes) -> int:
                nonlocal total_output, exceeded_output
                with output_lock:
                    if exceeded_output or total_output + len(chunk) > output_limit:
                        exceeded_output = True
                        engine.increment_epoch()
                        return -errno.EFBIG
                    target.extend(chunk)
                    total_output += len(chunk)
                    return len(chunk)

            # TemporaryFile uses O_TEMPORARY on Windows, so the OS deletes it even on hard kill.
            with Store(engine) as store, tempfile.TemporaryFile(
                prefix="aegis-code-input-", mode="w+b"
            ) as input_file:
                store.set_fuel(fuel)
                store.set_limits(memory_size=memory_bytes, instances=1, memories=1)
                store.set_epoch_deadline(1)
                input_file.write(stdin.encode("utf-8"))
                input_file.seek(0)
                with WasiConfig() as wasi:
                    wasi.env = [("PYTHONHOME", "/")]
                    wasi.argv = ["/python.wasm", "-B", "-S", "-c", "import os\nos.environ.clear()\n" + source]
                    wasi.stdin_file = input_file.name
                    wasi.stdout_custom = lambda chunk: capture(stdout, chunk)
                    wasi.stderr_custom = lambda chunk: capture(stderr, chunk)
                    wasi.preopen_dir(stdlib_dir, "/lib", fs_mutable=False)
                    store.set_wasi(wasi)
                with Module.deserialize_file(engine, module_path) as module:
                    watchdog = threading.Timer(timeout, engine.increment_epoch)
                    watchdog.daemon = True
                    watchdog.start()
                    try:
                        instance = linker.instantiate(store, module)
                        instance.exports(store)["_start"](store)
                    except ExitTrap as exc:
                        exit_code = exc.code
                    except Trap as exc:
                        trap_code = exc.trap_code if exc.trap_code is not None else "trap"
                    except WasmtimeError as exc:
                        wasm_error = str(exc)
                    finally:
                        watchdog.cancel()
                        watchdog.join()

    if exceeded_output:
        raise ValueError(f"Code output exceeds {output_limit} bytes")
    if exit_code is not None and exit_code != 0:
        error = stderr.decode("utf-8", errors="replace").strip()
        raise ValueError(error or f"Code execution exited with status {exit_code}")
    if trap_code is not None:
        if trap_code == TrapCode.INTERRUPT:
            raise ValueError(f"Code execution timed out after {timeout:g} seconds")
        if trap_code == TrapCode.OUT_OF_FUEL:
            raise ValueError("Code execution exceeded the CPU budget")
        raise ValueError("Code execution trapped inside the WASI sandbox")
    if wasm_error is not None:
        raise ValueError(f"Code sandbox execution failed: {wasm_error}")
    return stdout.decode("utf-8")


def _main() -> None:
    # -I -S omits site-packages. The parent supplies just the installed Wasmtime
    # package directory; no Python path or executable is accepted from nodes.
    sys.path.append(sys.argv[1])
    payload: dict[str, Any] = json.load(sys.stdin)
    try:
        _configure_process(float(payload["timeout"]))
        output = _run_wasi(
            sys.argv[2], sys.argv[3], _GUEST_SOURCE,
            json.dumps(payload, ensure_ascii=False),
            timeout=float(payload["timeout"]),
            memory_bytes=int(payload["memory_bytes"]),
            fuel=int(payload["fuel"]),
            output_limit=int(payload["output_limit"]),
        )
        response = json.loads(output)
    except Exception as exc:
        response = {"status": "err", "error": f"{type(exc).__name__}: {exc}"}
    # ASCII JSON avoids depending on the native interpreter's empty-env locale.
    sys.stdout.write(json.dumps(response, ensure_ascii=True))
    sys.stdout.flush()
    # The worker is disposable; OS teardown avoids a Tokio panic while CPython
    # finalizes WASI callbacks after an epoch/output trap in Wasmtime 50.
    os._exit(0)


if __name__ == "__main__":
    _main()
