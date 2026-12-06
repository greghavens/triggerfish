# Triggerfish Binary Installer for Windows
#
# Downloads a pre-built binary from GitHub Releases, verifies its checksum,
# and installs it. No Deno or git required.
#
# Usage: irm https://raw.githubusercontent.com/greghavens/triggerfish/main/scripts/install.ps1 | iex

$ErrorActionPreference = "Stop"

$Repo = "greghavens/triggerfish"
$InstallName = "triggerfish"
$ServiceName = "Triggerfish"

Write-Host ""
Write-Host "  Triggerfish Installer" -ForegroundColor Cyan
Write-Host "  ====================="
Write-Host ""

# --- Step 1: Detect architecture ---
# RuntimeInformation.OSArchitecture requires .NET Core/.NET 5+.
# Windows PowerShell 5.1 (ships with Windows) runs on .NET Framework 4.x
# where this API is unavailable. Fall back to PROCESSOR_ARCHITECTURE env var.

$Arch = $null
try {
    $Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
} catch {
    # .NET Framework — API not available
}

if (-not $Arch) {
    $Arch = $env:PROCESSOR_ARCHITECTURE  # AMD64, x86, ARM64
}

switch ($Arch) {
    { $_ -in "X64", "AMD64" }  { $ArchSuffix = "x64" }
    { $_ -in "Arm64", "ARM64" } { $ArchSuffix = "arm64" }
    default {
        Write-Host "[error] Unsupported architecture: $Arch" -ForegroundColor Red
        exit 1
    }
}

$BinaryName = "${InstallName}-windows-${ArchSuffix}.exe"
Write-Host "[ok] Detected platform: windows-${ArchSuffix}" -ForegroundColor Green

# --- Step 2: Determine latest version ---

if ($env:TRIGGERFISH_VERSION) {
    $Version = $env:TRIGGERFISH_VERSION
    Write-Host "[ok] Using specified version: $Version" -ForegroundColor Green
} else {
    Write-Host "Fetching latest version..."
    $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest"
    $Version = $Release.tag_name

    if (-not $Version) {
        Write-Host "[error] Could not determine latest version." -ForegroundColor Red
        exit 1
    }
    Write-Host "[ok] Latest version: $Version" -ForegroundColor Green
}

# --- Step 3: Download binary and checksum ---

$BaseUrl = "https://github.com/$Repo/releases/download/$Version"
$TempDir = Join-Path $env:TEMP ("triggerfish-install-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

function Get-VerifiedBinary($Name, $Manifest) {
    $file = Join-Path $TempDir $Name
    $sums = Join-Path $TempDir $Manifest
    Invoke-WebRequest -Uri "$BaseUrl/$Name" -OutFile $file
    Invoke-WebRequest -Uri "$BaseUrl/$Manifest" -OutFile $sums
    $hashes = @(Get-Content $sums | ForEach-Object {
        if ($_ -match ('^([a-fA-F0-9]{64})\s+\*?' + [regex]::Escape($Name) + '$')) { $Matches[1] }
    })
    if ($hashes.Count -ne 1 -or (Get-FileHash $file -Algorithm SHA256).Hash -ne $hashes[0]) {
        throw "Checksum verification failed for $Name"
    }
    return $file
}

try {
    $BinaryPath = Get-VerifiedBinary $BinaryName "SHA256SUMS.txt"
    $DesktopPath = Get-VerifiedBinary "triggerfish-tidepool-windows-${ArchSuffix}.exe" "SHA256SUMS-tauri.txt"
} catch {
    Remove-Item -Recurse -Force $TempDir
    throw
}

# --- Step 5: Install binary ---

$DefaultDir = Join-Path $env:LOCALAPPDATA "Triggerfish"

# Allow TRIGGERFISH_INSTALL_DIR env var to pre-set the directory (for silent installs)
if ($env:TRIGGERFISH_INSTALL_DIR) {
    $InstallDir = $env:TRIGGERFISH_INSTALL_DIR
} else {
    Write-Host ""
    Write-Host "Where should Triggerfish be installed?"
    Write-Host "  Default: $DefaultDir"
    Write-Host ""
    $UserInput = Read-Host "  Install directory (press Enter for default)"

    if ([string]::IsNullOrWhiteSpace($UserInput)) {
        $InstallDir = $DefaultDir
    } else {
        $InstallDir = $UserInput.Trim()
    }
}

# Create directory if needed, then verify we can write to it
try {
    if (-not (Test-Path $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }
    $TestFile = Join-Path $InstallDir ".triggerfish-write-test"
    [IO.File]::WriteAllText($TestFile, "test")
    Remove-Item -Path $TestFile -Force
} catch {
    Write-Host "[error] Cannot write to $InstallDir" -ForegroundColor Red
    Write-Host "  Choose a different directory or run as Administrator."
    Remove-Item -Recurse -Force $TempDir
    exit 1
}

$InstallPath = Join-Path $InstallDir "${InstallName}.exe"
$DesktopInstallPath = Join-Path $InstallDir "triggerfish-tidepool.exe"
Copy-Item -Path $BinaryPath -Destination $InstallPath -Force
Copy-Item -Path $DesktopPath -Destination $DesktopInstallPath -Force
Remove-Item -Recurse -Force $TempDir

Write-Host "[ok] Installed to $InstallPath" -ForegroundColor Green

try {
    $Programs = [Environment]::GetFolderPath("Programs", "Create")
    $Shell = New-Object -ComObject WScript.Shell
    $Shortcut = $Shell.CreateShortcut((Join-Path $Programs "Triggerfish Tidepool.lnk"))
    $Shortcut.TargetPath = (Get-Item -LiteralPath $DesktopInstallPath).FullName
    $Shortcut.Save()
} catch {
    Write-Warning "Could not create the Triggerfish Tidepool Start Menu shortcut: $_"
}

# Add to PATH if not already present
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($UserPath -notlike "*$InstallDir*") {
    [Environment]::SetEnvironmentVariable("Path", "$UserPath;$InstallDir", "User")
    $env:PATH = "$InstallDir;$env:PATH"
    Write-Host "[ok] Added $InstallDir to user PATH" -ForegroundColor Yellow
    Write-Host "  Restart your terminal for PATH changes to persist."
}

# --- Step 6: First-time setup ---

# Enable ANSI escape sequences in the console so the dive wizard's
# colored prompts (via Cliffy) render correctly on PowerShell 5.1.
# Windows 10+ supports Virtual Terminal Processing but it must be
# explicitly enabled on the console output handle.
try {
    Add-Type -MemberDefinition @"
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetStdHandle(int nStdHandle);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);
"@ -Namespace Win32 -Name NativeMethods -ErrorAction SilentlyContinue

    $handle = [Win32.NativeMethods]::GetStdHandle(-11)  # STD_OUTPUT_HANDLE
    $mode = [uint32]0
    [Win32.NativeMethods]::GetConsoleMode($handle, [ref]$mode) | Out-Null
    [Win32.NativeMethods]::SetConsoleMode($handle, $mode -bor 0x0004) | Out-Null  # ENABLE_VIRTUAL_TERMINAL_PROCESSING
} catch {
    # Ignore — VT processing not available (very old Windows)
}

Write-Host ""
& $InstallPath dive

# --- Step 7: Install and start daemon (Windows Service) ---

Write-Host ""
Write-Host "Installing Triggerfish daemon..."

$DataDir = Join-Path $env:USERPROFILE ".triggerfish"
$LogDir = Join-Path $DataDir "logs"
$ServiceExe = Join-Path $InstallDir "TriggerFishService.exe"

# Ensure data and log directories exist
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null

# Compile the C# service wrapper (uses csc.exe from .NET Framework, always
# present alongside Windows PowerShell 5.1 which this script runs under)
$CsSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.ServiceProcess;
public class TriggerFishService : ServiceBase
{
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetConsoleCtrlHandler(IntPtr HandlerRoutine, bool Add);
    private Process _proc;
    public TriggerFishService() { ServiceName = "Triggerfish"; CanStop = true; CanShutdown = true; }
    protected override void OnStart(string[] args)
    {
        var logDir = @"%%LOGDIR%%";
        var logFile = Path.Combine(logDir, "triggerfish.log");
        Directory.CreateDirectory(logDir);
        _proc = new Process();
        _proc.StartInfo.FileName = @"%%BINPATH%%";
        _proc.StartInfo.Arguments = "run";
        _proc.StartInfo.UseShellExecute = false;
        _proc.StartInfo.RedirectStandardOutput = true;
        _proc.StartInfo.RedirectStandardError = true;
        _proc.StartInfo.CreateNoWindow = true;
        _proc.StartInfo.EnvironmentVariables["TRIGGERFISH_DATA_DIR"] = @"%%DATADIR%%";
        _proc.StartInfo.EnvironmentVariables["PATH"] = @"%%USERPATH%%";
        var w = new StreamWriter(logFile, true) { AutoFlush = true };
        _proc.OutputDataReceived += (s, e) => { if (e.Data != null) try { w.WriteLine(e.Data); } catch {} };
        _proc.ErrorDataReceived += (s, e) => { if (e.Data != null) try { w.WriteLine(e.Data); } catch {} };
        _proc.Start();
        _proc.BeginOutputReadLine();
        _proc.BeginErrorReadLine();
    }
    protected override void OnStop() { GracefulStop(); }
    protected override void OnShutdown() { GracefulStop(); }
    void GracefulStop()
    {
        try
        {
            if (_proc == null || _proc.HasExited) return;
            // Send CTRL+C to the child process so Deno's SIGINT handler fires
            FreeConsole();
            if (AttachConsole((uint)_proc.Id))
            {
                SetConsoleCtrlHandler(IntPtr.Zero, true); // Disable ctrl-c for ourselves
                GenerateConsoleCtrlEvent(0 /*CTRL_C_EVENT*/, 0);
                _proc.WaitForExit(5000);
                FreeConsole();
                SetConsoleCtrlHandler(IntPtr.Zero, false); // Re-enable
            }
            // If still running after 5s, force kill
            if (!_proc.HasExited) { _proc.Kill(); _proc.WaitForExit(3000); }
        }
        catch {}
    }
    public static void Main() { ServiceBase.Run(new TriggerFishService()); }
}
'@

# Capture the user's PATH at install time so MCP subprocess spawning
# can find npx, node, deno, python, etc. Windows services run as SYSTEM
# and don't inherit the user's PATH.
$FullUserPath = $env:PATH

# Substitute paths into the C# source (these go into @"..." verbatim strings
# where backslashes are literal, so no extra escaping needed)
$CsSource = $CsSource.Replace('%%LOGDIR%%', $LogDir)
$CsSource = $CsSource.Replace('%%BINPATH%%', $InstallPath)
$CsSource = $CsSource.Replace('%%DATADIR%%', $DataDir)
$CsSource = $CsSource.Replace('%%USERPATH%%', $FullUserPath)

# Stop existing service if running (to release lock on TriggerFishService.exe)
$existingSvc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existingSvc -and $existingSvc.Status -eq 'Running') {
    Write-Host "  Stopping existing Triggerfish service..."
    try {
        Stop-Service -Name $ServiceName -Force -ErrorAction Stop
        Start-Sleep -Seconds 2
    } catch {
        Write-Host "[warn] Could not stop existing service. The service exe may be locked." -ForegroundColor Yellow
    }
}

$TempCs = Join-Path $env:TEMP "TriggerFishService.cs"
Set-Content -Path $TempCs -Value $CsSource -Encoding UTF8

$csc = Join-Path $env:windir "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = Join-Path $env:windir "Microsoft.NET\Framework\v4.0.30319\csc.exe" }

$DaemonInstalled = $false
if (-not (Test-Path $csc)) {
    Write-Host "[warn] C# compiler not found. Daemon will not auto-start." -ForegroundColor Yellow
    Write-Host "  Run 'triggerfish start' manually after installing .NET Framework."
} else {
    $cscOutput = & $csc /nologo /target:exe /reference:System.ServiceProcess.dll "/out:$ServiceExe" $TempCs 2>&1
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $ServiceExe)) {
        Write-Host "[warn] Failed to compile service wrapper:" -ForegroundColor Yellow
        Write-Host "  $cscOutput"
        Write-Host "  Run 'triggerfish start' manually to retry."
    } else {
        Write-Host "[ok] Service wrapper compiled" -ForegroundColor Green

        # Register and start the service (requires admin — elevate via UAC)
        $RegScript = @"
`$ErrorActionPreference = 'Stop'
`$svc = Get-Service -Name '$ServiceName' -ErrorAction SilentlyContinue
if (`$svc) {
    Stop-Service -Name '$ServiceName' -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    sc.exe delete '$ServiceName' | Out-Null
    Start-Sleep -Seconds 1
}
New-Service -Name '$ServiceName' -BinaryPathName '$ServiceExe' -DisplayName 'Triggerfish AI Agent' -Description 'Triggerfish AI Agent daemon' -StartupType Automatic
Start-Service -Name '$ServiceName'
"@
        $RegScriptPath = Join-Path $env:TEMP "triggerfish-register-service.ps1"
        Set-Content -Path $RegScriptPath -Value $RegScript -Encoding UTF8

        Write-Host "  Requesting administrator privileges to register service..."
        try {
            Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$RegScriptPath`""
            Remove-Item $RegScriptPath -Force -ErrorAction SilentlyContinue
        } catch {
            Remove-Item $RegScriptPath -Force -ErrorAction SilentlyContinue
            Write-Host "[warn] UAC elevation failed or was declined." -ForegroundColor Yellow
            Write-Host "  Run 'triggerfish start' from an admin terminal to install the daemon."
        }

        # Verify
        $svcCheck = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if ($svcCheck -and $svcCheck.Status -eq 'Running') {
            Write-Host "[ok] Daemon installed and running" -ForegroundColor Green
            $DaemonInstalled = $true
        } else {
            Write-Host "[warn] Service not running. Run 'triggerfish start' from an admin terminal." -ForegroundColor Yellow
        }
    }
}

Remove-Item $TempCs -Force -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Triggerfish is ready!" -ForegroundColor Cyan
Write-Host ""
if ($DaemonInstalled) {
    Write-Host "  triggerfish status    # Check daemon status"
} else {
    Write-Host "  triggerfish start     # Install and start the daemon"
}
Write-Host "  triggerfish patrol    # Run health check"
Write-Host "  triggerfish logs      # View logs"
Write-Host ""
