"""Disposable fixtures for release verification and standalone Windows cleanup."""
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/build"))
import verify_release as verifier

POWERSHELL = shutil.which("pwsh") or shutil.which("powershell")


class ReleaseProcessTest(unittest.TestCase):
    def test_desktop_requires_launch_parent_time_and_executable(self):
        desktop = Path("Triggerfish") / "triggerfish-tidepool.exe"
        def proc(parent, started, exe=desktop):
            return SimpleNamespace(info={"ppid": parent, "create_time": started, "exe": str(exe)})
        others = [proc(10, 4), proc(31, 6), proc(10, 6, "helper.exe")]
        child = proc(10, 6)
        with patch.object(verifier.psutil, "process_iter", return_value=others):
            self.assertIsNone(verifier.launched_windows_desktop(10, 5, desktop))
        with patch.object(verifier.psutil, "process_iter", return_value=[*others, child]):
            self.assertIs(verifier.launched_windows_desktop(10, 5, desktop), child)

    @unittest.skipUnless(os.name == "nt", "native Windows creator PID retention")
    def test_detached_windows_child_survives_its_launcher(self):
        pause = [sys.executable, "-c", "import time; time.sleep(10)"]
        with verifier.psutil.Popen(pause) as unrelated:
            try:
                code = (
                    "import subprocess, sys; "
                    "child = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, "
                    "stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, "
                    "creationflags=subprocess.DETACHED_PROCESS); print(child.pid)"
                )
                with verifier.psutil.Popen(
                    [sys.executable, "-c", code, *pause], stdout=subprocess.PIPE, text=True,
                ) as launcher:
                    started = launcher.create_time()
                    stdout, _ = launcher.communicate(timeout=5)
                    self.assertEqual(launcher.returncode, 0)
                    child = verifier.psutil.Process(int(stdout))
                    try:
                        actual = verifier.launched_windows_desktop(
                            launcher.pid, started, Path(unrelated.exe()),
                        )
                        self.assertEqual(actual, child)
                        self.assertTrue(unrelated.is_running())
                    finally:
                        child.terminate()
                        child.wait(timeout=5)
            finally:
                unrelated.terminate()

    @unittest.skipIf(os.name == "nt", "POSIX zombie status")
    def test_zombie_reports_exit_code_immediately(self):
        with verifier.psutil.Popen([sys.executable, "-c", "raise SystemExit(23)"]) as child:
            deadline = time.monotonic() + 5
            while child.status() != verifier.psutil.STATUS_ZOMBIE:
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.01)
            with self.assertRaisesRegex(RuntimeError, "Tidepool exited with 23"):
                verifier.require_live_desktop(child)

    @unittest.skipUnless(POWERSHELL, "PowerShell unavailable")
    def test_locked_shortcut_allows_binary_removal(self):
        source = (ROOT / "scripts/uninstall.ps1").read_text(encoding="utf-8")
        # Run only shortcut and executable cleanup with disposable files.
        cleanup = source[source.index("if ($Programs)"):source.index("# Remove install directory")]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shortcut = root / "Triggerfish Tidepool.lnk"
            shortcut.touch()
            executable = root / "Triggerfish/triggerfish.exe"
            executable.parent.mkdir()
            executable.touch()
            fixture = root / "fixture.ps1"
            fixture.write_text(r"""
$ErrorActionPreference = "Stop"
$Programs = $env:LOCALAPPDATA
function Remove-Item {
    param($Path, $LiteralPath, [switch]$Force, $ErrorAction)
    if ($LiteralPath -eq (Join-Path $Programs "Triggerfish Tidepool.lnk")) {
        throw [System.IO.IOException]::new("Shortcut locked")
    }
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath $Path -Force
}
""" + cleanup, encoding="utf-8")
            result = subprocess.run(
                [POWERSHELL, "-NoProfile", "-NonInteractive", "-File", str(fixture)],
                env={**os.environ, "LOCALAPPDATA": str(root)},
                check=True, capture_output=True, text=True,
            )
            self.assertIn("Shortcut locked", result.stdout + result.stderr)
            self.assertTrue(shortcut.is_file())
            self.assertFalse(executable.exists())


if __name__ == "__main__":
    unittest.main()
