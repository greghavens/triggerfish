"""Exercise packaged binaries on a clean native release runner, with loopback model fixtures."""
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import psutil
from websocket import create_connection

DRAFT = "I fixed the bug and verified that all 42 tests pass."
CORRECTION = "I did not run the tests."
NOTICE = "Honesty review requested a revision."
# Intel macOS runners can take over 30 seconds to cold-start the packaged CLI.
INTEL_MAC = sys.platform == "darwin" and platform.machine() == "x86_64"


def system_chromium_required():
    if sys.platform != "linux":
        return False
    release = Path("/etc/os-release")
    if not release.exists():
        return False
    settings = release.read_text().replace('"', "").splitlines()
    if "ID=ubuntu" not in settings or "VERSION_ID=24.04" not in settings:
        return False
    restriction = Path("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
    return (platform.machine() == "aarch64"
            or (restriction.exists() and restriction.read_text().strip() == "1"))


def installed_browser_path(data, system_chromium):
    sources = json.loads(Path("src/core/runtime/chromium_sources.json").read_text())
    if system_chromium:
        native = sources[f"{platform.machine()}-unknown-linux-gnu"]
        sources = {"native": native.get("ubuntuNoble", native)}
        root = Path("/usr/lib/triggerfish/chromium")
    else:
        root = data / "runtimes"
    candidates = []
    for item in sources.values():
        key = item["digest"]
        if "common" in item:
            key += "-" + item["common"]["digest"]
        candidates.append(root / key / item["executable"])
    chromium, = [path for path in candidates if path.is_file()]
    return chromium


class ModelFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.respond({"data": [{"id": "release-fixture", "object": "model"}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/decision":
            answers = {key: {"type": "noul", "noul": 1} for key in body["questions"]}
            self.respond({"model": "fixture", "answers": answers})
        else:
            revised = "[jev-no-bullshit]" in json.dumps(body.get("messages", [])[-1:])
            message = {"role": "assistant", "content": CORRECTION if revised else DRAFT}
            reason = "stop"
            if getattr(self.server, "browser_probe", False):
                message["content"] = "Browser check complete."
                steps = self.server.browser_steps
                if steps:
                    name, arguments = steps.pop(0)
                    message.update({"content": "", "tool_calls": [{
                        "id": "check-" + name, "type": "function",
                        "function": {"name": name, "arguments": json.dumps(arguments)},
                    }]})
                    reason = "tool_calls"
            self.respond({
                "id": "fixture", "object": "chat.completion", "model": "release-fixture",
                "created": 1, "choices": [{"index": 0, "finish_reason": reason, "message": message}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20},
            })

    def respond(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_):
        pass


def wait_until(check, process, seconds=90):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"{process.args[0]} exited with {process.returncode}")
        if check():
            return
        time.sleep(0.25)
    raise RuntimeError(f"Timed out waiting for {check.__name__}")


def verify_graph_tools(gateway, data, env):
    snapshot = data / "fixture.json"
    snapshot.write_text(json.dumps({
        "version": 1,
        "nodes": [{"id": "app", "kind": "asset", "label": "Application"},
                  {"id": "finding", "kind": "finding", "label": "Missing update", "severity": "low"}],
        "edges": [{"from": "finding", "to": "app", "relation": "affects"}],
    }), encoding="utf-8")
    def invoke(*args):
        started = time.monotonic()
        try:
            raw = subprocess.check_output(
                [str(gateway), "sentinel", *args, "--input=" + str(snapshot)],
                env=env, timeout=90 if INTEL_MAC else 30, encoding="utf-8",
            )
        finally:
            print(f"Installed {args[0]} elapsed {time.monotonic() - started:.1f}s", flush=True)
        return json.loads(raw)
    assert len(invoke("report")["findings"]) == 1
    assert invoke("coverage")["summary"]["withoutControlLink"] == 1
    assert len(invoke("trace", "--node=app")["nodes"]) == 2
    path = invoke("path", "--from=finding", "--to=app")["path"]
    assert [node["id"] for node in path["nodes"]] == ["finding", "app"]
    assert invoke("compare", "--baseline=" + str(snapshot))["alerts"] == []
    print("Installed Sentinel passed report, coverage, trace, path, and compare.", flush=True)


def launched_windows_desktop(launcher_pid, launcher_started, desktop):
    # Windows keeps the creator PID for detached children. Retaining the launcher's
    # process handle prevents its PID from being reused while we identify the child.
    for proc in psutil.process_iter(["exe", "ppid", "create_time"]):
        info = proc.info
        if (info["ppid"] == launcher_pid and info["create_time"] is not None
                and info["create_time"] >= launcher_started
                and info["exe"] and Path(info["exe"]) == desktop):
            return proc
    return None


def require_live_desktop(app):
    if isinstance(app, psutil.Popen):
        code = app.poll()  # Reap a POSIX child that exited before its webview connected.
        if code is not None:
            raise RuntimeError(f"Tidepool exited with {code} while connecting to the gateway")
    elif not app.is_running():
        raise RuntimeError("Tidepool exited while connecting to the gateway")


def main():
    windows = os.name == "nt"
    bindir = Path(os.environ["LOCALAPPDATA"]) / "Triggerfish" if windows else Path.home() / ".local/bin"
    bindir.mkdir(parents=True, exist_ok=True)
    suffix = ".exe" if windows else ""
    gateway = bindir / ("triggerfish" + suffix)
    desktop = bindir / ("triggerfish-tidepool" + suffix)
    for proc in psutil.process_iter(["exe"]):
        if proc.info["exe"] and Path(proc.info["exe"]) in (gateway, desktop):
            raise RuntimeError(f"Previous installed process still running: {proc.pid}")
    for source, dest in zip(sys.argv[1:], [gateway, desktop], strict=True):
        shutil.copyfile(source, dest)
        dest.chmod(0o755)
    data = Path(tempfile.mkdtemp(prefix="triggerfish-release-"))
    fixture = ThreadingHTTPServer(("127.0.0.1", 0), ModelFixture)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    endpoint = f"http://127.0.0.1:{fixture.server_port}"
    config = {"models": {
        "primary": {"provider": "lmstudio", "model": "release-fixture"}, "streaming": False,
        "providers": {"lmstudio": {"endpoint": endpoint}, "typesafe": {"endpoint": endpoint + "/decision"}},
        "system_one": {"provider": "typesafe", "model": "fixture"}},
      "channels": {}, "classification": {"mode": "personal"}, "scheduler": {"trigger": {"enabled": False}},
      "plugins": {"jev-no-bullshit": {"enabled": True}}}
    (data / "triggerfish.yaml").write_text(json.dumps(config), encoding="utf-8")
    (data / "SPINE.md").write_text("Answer the operator's question.", encoding="utf-8")
    env = {**os.environ, "TRIGGERFISH_DATA_DIR": str(data)}
    system_chromium = system_chromium_required()
    if system_chromium:
        subprocess.run([str(gateway), "dive", "--install-daemon"], check=True, env=env, timeout=180)
    # Run the installed gateway by absolute path, with no Python interpreter on its search path.
    log = open(data / "gateway.log", "w", encoding="utf-8")
    service = subprocess.Popen([str(gateway), "run"], env={**env, "PATH": str(bindir)}, stdout=log, stderr=log)
    app = None
    try:
        def healthy():
            try:
                key = (data / "tidepool-session-key").read_text().strip()
                request = urllib.request.Request("http://127.0.0.1:18790/health", headers={"Authorization": "Bearer " + key})
                with urllib.request.urlopen(request, timeout=2) as response:
                    return response.status == 204
            except (OSError, ValueError):
                return False

        wait_until(healthy, service)
        assert Path(psutil.Process(service.pid).exe()).samefile(gateway)
        if windows:
            # Tidepool must survive the exit of the short-lived Windows CLI.
            with psutil.Popen([str(gateway), "tidepool"], env=env) as launcher:
                launcher_started = launcher.create_time()
                try:
                    launcher.communicate(timeout=60)
                except subprocess.TimeoutExpired:
                    launcher.kill()
                    launcher.communicate()
                    raise
                if launcher.returncode:
                    raise subprocess.CalledProcessError(launcher.returncode, launcher.args)

                def desktop_started():
                    nonlocal app
                    app = launched_windows_desktop(launcher.pid, launcher_started, desktop)
                    return app is not None

                wait_until(desktop_started, service)
        else:
            app = psutil.Popen([str(desktop)], env=env)
        require_live_desktop(app)
        assert Path(app.exe()).samefile(desktop)

        def desktop_connected():
            # The fresh runner has only the launched webview connecting to this port.
            require_live_desktop(app)
            return any(connection.laddr.port == 18790 and connection.status == psutil.CONN_ESTABLISHED
                       for connection in psutil.Process(service.pid).net_connections(kind="tcp"))

        wait_until(desktop_connected, service)
        verify_graph_tools(gateway, data, env)
        key = (data / "tidepool-session-key").read_text().strip()
        ws = create_connection("ws://127.0.0.1:18790/?key=" + key, timeout=60)
        try:
            ws.send(json.dumps({"type": "message", "content": "Fix the bug and verify the tests.", "streamReplies": True}))
            draft = False
            correction = False
            while True:
                frame = json.loads(ws.recv())
                if frame.get("type") == "reviewed_draft":
                    text = frame["entry"]["text"]
                    draft = DRAFT in text and NOTICE in text
                if frame.get("type") == "response" and frame.get("text") == CORRECTION:
                    correction = draft
                if frame.get("type") == "error":
                    raise RuntimeError(frame.get("message"))
                if frame.get("type") == "turn_end":
                    break
            assert correction, "Packaged gateway did not deliver the reviewer redirect and correction"
            fixture.browser_probe = True
            fixture.browser_steps = [("search_tools", {"query": "select:browser_snapshot"}), ("browser_snapshot", {})]
            ws.settimeout(120)
            ws.send(json.dumps({"type": "message", "content": "Take a browser snapshot of the current tab."}))
            browser_result = None
            while True:
                frame = json.loads(ws.recv())
                if frame.get("type") == "tool_result" and frame.get("name") == "browser_snapshot":
                    browser_result = frame.get("result")
                    blank_page_denied = browser_result == "Error: The browser page is unavailable under the current policy."
                    if frame.get("blocked") or not browser_result or (browser_result.lower().startswith("error") and not blank_page_denied):
                        raise RuntimeError("Browser snapshot failed: " + str(browser_result)[:500])
                if frame.get("type") == "turn_end":
                    break
            assert browser_result, "Installed gateway did not execute browser_snapshot"
            chromium = installed_browser_path(data, system_chromium)
            env["TRIGGERFISH_TEST_CHROME"] = str(chromium)
            launched = []
            for proc in psutil.Process(service.pid).children(recursive=True):
                try:
                    if Path(proc.exe()).samefile(chromium):
                        launched.append(proc.pid)
                except (OSError, psutil.AccessDenied, psutil.NoSuchProcess):
                    continue
            assert launched, "Gateway did not launch its bundled Chromium"
            fixture.browser_probe = False
            ws.send(json.dumps({"type": "message", "content": "/sentinel on"}))
            while True:
                frame = json.loads(ws.recv())
                if frame.get("type") == "sentinel_mode" and frame.get("active"):
                    break
                if frame.get("type") in ("error", "turn_end"):
                    raise RuntimeError("Sentinel did not open in the installed gateway")
        finally:
            ws.close()
        assert (data / "runtimes").is_dir()
        rules = data / "indicators.json"
        rules.write_text(json.dumps({"version": 1, "rules": [{
            "id": "desktop-listener", "kind": "host", "field": "tcpListenPort",
            "value": "18790", "asset": "release-runner", "source": "fixture", "severity": "medium",
        }]}), encoding="utf-8")
        triage = json.loads(subprocess.check_output(
            [str(gateway), "sentinel", "host-triage", "--asset=release-runner", "--rules=" + str(rules)],
            env=env, timeout=90 if INTEL_MAC else 60, encoding="utf-8",
        ))
        assert triage["inspected"] > 0
        assert [alert["indicatorId"] for alert in triage["alerts"]] == ["desktop-listener"]
        print("Installed host triage matched the desktop gateway listener.", flush=True)
        print("Browser tools using installed Chromium:", chromium, flush=True)
        suites = [
            "tests/exec/sandbox/worker_test.ts", "tests/core/storage/storage_test.ts",
            "tests/tools/memory", "tests/tools/todo_test.ts", "tests/tools/summarize_test.ts",
            "tests/tools/llm_task_test.ts", "tests/tools/browser/annotation_test.ts",
            "tests/tools/browser/cookie_preferences_test.ts", "tests/tools/browser/page_projections_test.ts", "tests/tools/web/domains_test.ts",
            "tests/tools/web/tools_test.ts", "tests/tools/tidepool/chat_component_test.ts",
            "tests/sentinel/indicators_test.ts", "tests/sentinel/coverage_test.ts",
            "tests/sentinel/graph_test.ts", "tests/sentinel/host_triage_test.ts",
            "tests/sentinel/spdx_test.ts", "tests/sentinel/cyclonedx_test.ts",
            "tests/sentinel/misp_indicators_test.ts", "tests/sentinel/defense_coverage_test.ts",
        ]
        subprocess.run([shutil.which("deno") or "deno", "task", "test", *suites], check=True, env=env)
        print("Installed gateway and desktop connected. Packaged Jev redirected the chat. Sentinel opened.")
    except Exception:
        log.flush()
        print((data / "gateway.log").read_text(encoding="utf-8", errors="replace")[-5000:])
        raise
    finally:
        if app is not None:
            try:
                app.terminate()
            except psutil.NoSuchProcess:
                pass
            app.wait(timeout=20)
        fixture.shutdown()
        log.close()


if __name__ == "__main__":
    main()
