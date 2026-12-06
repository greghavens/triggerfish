/** Read authoritative Windows ACLs for Sentinel operator-owned paths. */
import { join } from "@std/path";

const CACHE_MS = 10_000;
const MAX_CACHE_ENTRIES = 256;

const inspect = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
$directory = $env:TF_ACL_DIRECTORY -eq '1'
$acl = if ($directory) {
  [IO.Directory]::GetAccessControl($env:TF_ACL_PATH)
} else {
  [IO.File]::GetAccessControl($env:TF_ACL_PATH)
}
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
  throw 'Untrusted owner'
}
$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
if (!$rules.Count) { throw 'Empty access control list' }
foreach ($ace in $rules) {
  if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -in $trusted) { continue }
  # OWNER RIGHTS refers to the owner already validated above.
  if ($ace.IdentityReference.Value -eq 'S-1-3-4') { continue }
  $inheritOnly = $ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly
  # CREATOR OWNER only applies to children whose creator is already trusted.
  if ($inheritOnly -and $ace.IdentityReference.Value -eq 'S-1-3-0') { continue }
  $rights = [int]$ace.FileSystemRights
  $inheritedByFiles = $ace.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit
  if ($directory -and $inheritedByFiles -and ($rights -band 0x500D0156)) {
    throw 'Inherited write access granted to another principal'
  }
  if (!$inheritOnly -and ($rights -band 0x500D0156)) {
    throw 'Write access granted to another principal'
  }
}
`;

const verdicts = new Map<string, { checkedAt: number; trusted: boolean }>();

function trustedWindowsPath(path: string, directory: boolean): boolean {
  const key = `${directory ? "d" : "f"}:${path}`;
  const now = performance.now();
  const cached = verdicts.get(key);
  if (cached) {
    if (now - cached.checkedAt < CACHE_MS) return cached.trusted;
    verdicts.delete(key);
  }
  if (Deno.build.os !== "windows") return true;
  const shell = join(
    Deno.env.get("SystemRoot") ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const result = new Deno.Command(shell, {
    args: ["-NoProfile", "-NonInteractive", "-Command", inspect],
    env: {
      TF_ACL_PATH: path,
      TF_ACL_DIRECTORY: directory ? "1" : "0",
    },
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).outputSync();
  if (!result.success) return false;
  if (verdicts.size >= MAX_CACHE_ENTRIES) {
    for (const [entry, value] of verdicts) {
      if (now - value.checkedAt >= CACHE_MS) verdicts.delete(entry);
    }
    if (verdicts.size >= MAX_CACHE_ENTRIES) verdicts.clear();
  }
  verdicts.set(key, { checkedAt: now, trusted: true });
  return true;
}

/** True when the directory owner is trusted and no other principal may write it. */
export function isTrustedWindowsDirectory(path: string): boolean {
  return trustedWindowsPath(path, true);
}

/** True when the file owner is trusted and no other principal may write it. */
export function isTrustedWindowsFile(path: string): boolean {
  return trustedWindowsPath(path, false);
}
