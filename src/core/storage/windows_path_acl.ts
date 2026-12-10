/** @module core/storage/windows_path_acl */

/** Inspect the current Win32 owner and DACL without caching path-based verdicts. */
function loadSecurity() {
  const kernel = Deno.dlopen("kernel32.dll", {
    GetCurrentProcess: { parameters: [], result: "pointer" },
    CloseHandle: { parameters: ["pointer"], result: "i32" },
    LocalFree: { parameters: ["pointer"], result: "pointer" },
  });
  const security = Deno.dlopen("advapi32.dll", {
    GetNamedSecurityInfoW: {
      parameters: [
        "buffer",
        "u32",
        "u32",
        "buffer",
        "pointer",
        "buffer",
        "pointer",
        "buffer",
      ],
      result: "u32",
    },
    OpenProcessToken: {
      parameters: ["pointer", "u32", "buffer"],
      result: "i32",
    },
    GetTokenInformation: {
      parameters: ["pointer", "u32", "buffer", "u32", "buffer"],
      result: "i32",
    },
    GetAce: { parameters: ["pointer", "u32", "buffer"], result: "i32" },
  });
  return { kernel: kernel.symbols, security: security.symbols };
}
let api: ReturnType<typeof loadSecurity> | undefined;

function sid(pointer: Deno.PointerValue, extent = 68): string {
  if (!pointer || extent < 8) {
    throw Error("Missing Windows security identifier");
  }
  const view = new Deno.UnsafePointerView(pointer);
  const count = view.getUint8(1);
  if (view.getUint8() !== 1 || count > 15 || 8 + count * 4 > extent) {
    throw Error("Invalid Windows security identifier");
  }
  let authority = 0;
  for (let i = 2; i < 8; i++) authority = authority * 256 + view.getUint8(i);
  const parts = ["S", "1", String(authority)];
  for (let i = 0; i < count; i++) parts.push(String(view.getUint32(8 + 4 * i)));
  return parts.join("-");
}

function currentUser({ kernel, security }: ReturnType<typeof loadSecurity>) {
  const token = new BigUint64Array(1);
  if (!security.OpenProcessToken(kernel.GetCurrentProcess(), 8, token)) {
    throw Error("Cannot query Windows process identity");
  }
  const handle = Deno.UnsafePointer.create(token[0]);
  try {
    const size = new Uint32Array(1);
    const user = new Uint8Array(256);
    if (!security.GetTokenInformation(handle, 1, user, user.length, size)) {
      throw Error("Cannot read Windows process identity");
    }
    return sid(
      Deno.UnsafePointer.create(
        new DataView(user.buffer).getBigUint64(0, true),
      ),
    );
  } finally {
    kernel.CloseHandle(handle);
  }
}

export function trustedWindowsPath(
  path: string,
  directory: boolean,
  privateFileAccess = false,
): boolean {
  if (Deno.build.os !== "windows") return true;
  const { kernel, security } = api ??= loadSecurity();
  const name = new Uint16Array(path.length + 1);
  for (let i = 0; i < path.length; i++) name[i] = path.charCodeAt(i);
  const owner = new BigUint64Array(1);
  const acl = new BigUint64Array(1);
  const descriptor = new BigUint64Array(1);
  // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
  if (
    security.GetNamedSecurityInfoW(
      name,
      1,
      5,
      owner,
      null,
      acl,
      null,
      descriptor,
    )
  ) return false;
  try {
    const trusted = new Set([
      currentUser({ kernel, security }),
      "S-1-5-18",
      "S-1-5-32-544",
    ]);
    if (!trusted.has(sid(Deno.UnsafePointer.create(owner[0])))) return false;
    const dacl = Deno.UnsafePointer.create(acl[0]);
    if (!dacl) return false;
    const count = new Deno.UnsafePointerView(dacl).getUint16(4);
    if (!count) return false;
    const address = new BigUint64Array(1);
    for (let i = 0; i < count; i++) {
      if (!security.GetAce(dacl, i, address)) return false;
      const pointer = Deno.UnsafePointer.create(address[0]);
      if (!pointer) return false;
      const ace = new Deno.UnsafePointerView(pointer);
      const type = ace.getUint8();
      if (type === 1) continue; // ACCESS_DENIED_ACE
      if (type !== 0) return false; // Unknown permission semantics.
      const who = sid(
        Deno.UnsafePointer.offset(pointer, 8),
        ace.getUint16(2) - 8,
      );
      const flags = ace.getUint8(1);
      const inheritOnly = (flags & 8) !== 0;
      if (
        trusted.has(who) || who === "S-1-3-4" ||
        (inheritOnly && who === "S-1-3-0")
      ) continue;
      const rights = ace.getUint32(4);
      const write = 0x500D0156;
      if (!inheritOnly && (rights & write)) return false;
      if (directory && (flags & 3) && (rights & write)) return false;
      if (
        privateFileAccess && (!directory || (flags & 1)) &&
        (rights & 0xF01F01FF)
      ) return false;
    }
    return true;
  } finally {
    kernel.LocalFree(Deno.UnsafePointer.create(descriptor[0]));
  }
}
