/** Validate the Windows DACLs protecting the admission database. */
import { join } from "@std/path";

const inspect = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
function Assert-Private($path, $mask) {
  $acl = Get-Acl -LiteralPath $path
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'Untrusted owner' }
  $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  if (!$rules.Count) { throw 'Empty access control list' }
  foreach ($ace in $rules) {
    if ($ace.AccessControlType -eq 'Allow' -and
        !($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
        $ace.IdentityReference.Value -notin $trusted -and
        ([int]$ace.FileSystemRights -band $mask)) { throw 'Access granted to another principal' }
  }
}
Assert-Private ([IO.Path]::GetDirectoryName($env:TF_ADMISSION_FILE)) 0xD0156
if (![IO.File]::Exists($env:TF_ADMISSION_FILE)) {
  $security = New-Object Security.AccessControl.FileSecurity
  $security.SetAccessRuleProtection($true, $false)
  foreach ($id in $trusted) {
    $sid = New-Object Security.Principal.SecurityIdentifier($id)
    $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')))
  }
  try {
    $file = New-Object IO.FileStream($env:TF_ADMISSION_FILE, [IO.FileMode]::CreateNew,
      [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $security)
    $file.Dispose()
  } catch [IO.IOException] {
    if (![IO.File]::Exists($env:TF_ADMISSION_FILE)) { throw }
  }
}
Assert-Private $env:TF_ADMISSION_FILE 0x1F01FF
`;

export function verifyWindowsAdmissionAcl(path: string) {
  const shell = join(
    Deno.env.get("SystemRoot") ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const result = new Deno.Command(shell, {
    args: ["-NoProfile", "-NonInteractive", "-Command", inspect],
    env: { TF_ADMISSION_FILE: path },
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).outputSync();
  if (!result.success) {
    throw new Error(
      "Invalid scheduler admission permissions: " +
        new TextDecoder().decode(result.stderr).slice(0, 256),
    );
  }
}
