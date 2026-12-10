/**
 * Validate the Windows DACLs protecting private SQLite databases.
 *
 * @module
 */

import { trustedWindowsPath } from "./windows_path_acl.ts";
import { dirname, join } from "@std/path";

const inspect = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
function Assert-Private($path, $directory) {
  $acl = if ($directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'Untrusted owner' }
  $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  if (!$rules.Count) { throw 'Empty access control list' }
  foreach ($ace in $rules) {
    if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -in $trusted) { continue }
    # OWNER RIGHTS refers to the owner already checked above, including on private temp directories.
    if ($ace.IdentityReference.Value -eq 'S-1-3-4') { continue }
    $inheritOnly = $ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly
    $inheritedByFiles = $ace.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit
    $rights = [int]$ace.FileSystemRights
    if ($inheritOnly -and $ace.IdentityReference.Value -eq 'S-1-3-0') { continue }
    if ((!$directory -or $inheritedByFiles) -and ($rights -band 0xF01F01FF)) {
      throw 'File access granted to another principal'
    }
    if ($directory -and !$inheritOnly -and ($rights -band 0x500D0156)) {
      throw 'Directory write access granted to another principal'
    }
  }
}
Assert-Private ([IO.Path]::GetDirectoryName($env:TF_PRIVATE_DATABASE)) $true
if (![IO.File]::Exists($env:TF_PRIVATE_DATABASE)) {
  $security = New-Object Security.AccessControl.FileSecurity
  $security.SetAccessRuleProtection($true, $false)
  foreach ($id in $trusted) {
    $sid = [Security.Principal.SecurityIdentifier]::new($id)
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  }
  try {
    $file = [IO.FileStream]::new($env:TF_PRIVATE_DATABASE, [IO.FileMode]::CreateNew,
      [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $security)
    $file.Dispose()
  } catch [IO.IOException] {
    if (![IO.File]::Exists($env:TF_PRIVATE_DATABASE)) { throw }
  }
}
Assert-Private $env:TF_PRIVATE_DATABASE $false
`;

/** Require private file access and an operator-controlled parent directory. */
export function verifyWindowsDatabaseAcl(path: string) {
  if (!trustedWindowsPath(dirname(path), true, true)) throw Error("Invalid private database directory permissions.");
  try {
    Deno.lstatSync(path);
    if (!trustedWindowsPath(path, false, true)) throw Error("Invalid private database permissions.");
    return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  // Only first creation needs an explicit, protected DACL.
  const shell = join(
    Deno.env.get("SystemRoot") ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const result = new Deno.Command(shell, {
    args: ["-NoProfile", "-NonInteractive", "-Command", inspect],
    env: { TF_PRIVATE_DATABASE: path },
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).outputSync();
  if (!result.success) {
    throw new Error(
      "Invalid private database permissions: " +
        new TextDecoder().decode(result.stderr).slice(0, 256),
    );
  }
}
