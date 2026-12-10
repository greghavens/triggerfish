/** @module sentinel/attack_identity */

/** LDAP, SMB, Kerberos, and email posture checks for Sentinel. */

// ─── Minimal BER/LDAP client ────────────────────────────────────────────────

function berLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let value = length; value > 0; value >>= 8) bytes.unshift(value & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function ber(tag: number, ...content: readonly (readonly number[])[]) {
  const body = content.flat();
  return new Uint8Array([tag, ...berLength(body.length), ...body]);
}

function berInteger(value: number, tag = 0x02) {
  if (value === 0) return ber(tag, [0]);
  const bytes: number[] = [];
  for (let next = value; next > 0; next >>= 8) bytes.unshift(next & 0xff);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return ber(tag, bytes);
}

function berBoolean(value: boolean) {
  return ber(0x01, [value ? 0xff : 0x00]);
}

function berOctet(value: string) {
  return ber(0x04, [...new TextEncoder().encode(value)]);
}

function berSequence(...parts: readonly Uint8Array[]) {
  return ber(0x30, ...parts.map((part) => [...part]));
}

interface BerValue {
  readonly tag: number;
  readonly value: Uint8Array;
  readonly end: number;
}

function readBer(buffer: Uint8Array, offset: number): BerValue | undefined {
  if (offset + 2 > buffer.length) return;
  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let cursor = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || cursor + count > buffer.length) return;
    length = 0;
    for (let index = 0; index < count; index++) {
      length = (length << 8) | buffer[cursor + index];
    }
    cursor += count;
  }
  if (cursor + length > buffer.length) return;
  return {
    tag,
    value: buffer.subarray(cursor, cursor + length),
    end: cursor + length,
  };
}

function berChildren(value: Uint8Array) {
  const children: BerValue[] = [];
  let offset = 0;
  while (offset < value.length) {
    const child = readBer(value, offset);
    if (!child) break;
    children.push(child);
    offset = child.end;
  }
  return children;
}

function berText(value: Uint8Array) {
  return new TextDecoder().decode(value);
}

async function readExact(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  length: number,
) {
  const buffer = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const { done, value } = await reader.read();
    if (done) return;
    const take = Math.min(value.length, length - offset);
    buffer.set(value.subarray(0, take), offset);
    offset += take;
  }
  return buffer;
}

async function writeAll(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  value: Uint8Array,
) {
  await writer.write(value);
}

async function readBerFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
) {
  const tag = await readExact(reader, 1);
  if (!tag) return;
  const first = await readExact(reader, 1);
  if (!first) return;
  let length = first[0];
  let extra: Uint8Array | undefined;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4) return;
    extra = await readExact(reader, count);
    if (!extra) return;
    length = 0;
    for (const byte of extra) length = (length << 8) | byte;
  }
  const body = await readExact(reader, length);
  if (!body) return;
  const full = new Uint8Array([
    ...tag,
    ...first,
    ...(extra ?? []),
    ...body,
  ]);
  return readBer(full, 0);
}

async function ldapMessage(
  connection: Deno.Conn,
  request: Uint8Array,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const reader = connection.readable.getReader();
  const writer = connection.writable.getWriter();
  try {
    await writeAll(writer, request);
    return await Promise.race([
      readBerFrame(reader),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), timeoutMs)
      ),
      new Promise<undefined>((resolve) => {
        signal?.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
      }),
    ]);
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

function ldapResult(protocolOp: BerValue) {
  const children = berChildren(protocolOp.value);
  const raw = children[0]?.tag === 0x0a ? children[0].value : undefined;
  let code = -1;
  if (raw) {
    code = 0;
    for (const byte of raw) code = (code << 8) | byte;
  }
  const diagnostic = children[2] ? berText(children[2].value) : "";
  return { resultCode: code, diagnostic };
}

function ldapAttributes(protocolOp: BerValue) {
  const children = berChildren(protocolOp.value);
  const dn = children[0] ? berText(children[0].value) : "";
  const attributes: Record<string, string[]> = {};
  for (const item of berChildren(children[1]?.value ?? new Uint8Array())) {
    const parts = berChildren(item.value);
    const name = parts[0] ? berText(parts[0].value) : "";
    const values = parts[1]
      ? berChildren(parts[1].value).map((value) => berText(value.value))
      : [];
    if (name) attributes[name] = values;
  }
  return { dn, attributes };
}

function ldapBindRequest(username: string, password: string) {
  const bind = ber(
    0x60,
    [...berInteger(3)],
    [...berOctet(username)],
    [...ber(0x80, [...new TextEncoder().encode(password)])],
  );
  return berSequence(berInteger(1), bind);
}

export interface LdapResult {
  readonly host: string;
  readonly port: number;
  readonly bindResult?: { resultCode: number; diagnostic: string };
  readonly entries: readonly {
    dn: string;
    attributes: Readonly<Record<string, readonly string[]>>;
  }[];
  readonly searchResult?: { resultCode: number; diagnostic: string };
}

/** Bind (optionally) and read the root DSE with a bounded BER client. */
export async function ldapRootDse(input: {
  readonly host: string;
  readonly port: number;
  readonly tls?: boolean;
  readonly username?: string;
  readonly password?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<LdapResult | undefined> {
  if (input.signal?.aborted) return;
  const connection = input.tls
    ? await Deno.connectTls({ hostname: input.host, port: input.port })
      .catch(() => undefined)
    : await Deno.connect({ hostname: input.host, port: input.port })
      .catch(() => undefined);
  if (!connection) return;
  try {
    const bind = await ldapMessage(
      connection,
      ldapBindRequest(input.username ?? "", input.password ?? ""),
      input.timeoutMs,
      input.signal,
    );
    const bindResult = bind ? ldapResult(bind) : undefined;
    if (bindResult && bindResult.resultCode !== 0) {
      return {
        host: input.host,
        port: input.port,
        bindResult,
        entries: [],
      };
    }
    const attributes = [
      "namingContexts",
      "supportedLDAPVersion",
      "supportedControl",
      "supportedSASLMechanisms",
      "defaultNamingContext",
      "dnsHostName",
      "domainFunctionality",
    ];
    const search = ber(
      0x63,
      [...berOctet("")],
      [...berInteger(0, 0x0a)],
      [...berInteger(0, 0x0a)],
      [...berInteger(1)],
      [...berInteger(10)],
      [...berBoolean(false)],
      [...ber(0x87, [...new TextEncoder().encode("objectClass")])],
      [...berSequence(...attributes.map((name) => berOctet(name)))],
    );
    const message = berSequence(berInteger(2), search);
    const reader = connection.readable.getReader();
    const writer = connection.writable.getWriter();
    const entries: {
      dn: string;
      attributes: Record<string, string[]>;
    }[] = [];
    let searchResult: LdapResult["searchResult"];
    try {
      await writeAll(writer, message);
      const deadline = Date.now() + input.timeoutMs;
      while (Date.now() < deadline && !input.signal?.aborted) {
        const response = await readBerFrame(reader);
        if (!response) break;
        const children = berChildren(response.value);
        const protocolOp = children[1];
        if (!protocolOp) break;
        if (protocolOp.tag === 0x64) {
          entries.push(ldapAttributes(protocolOp));
        } else if (protocolOp.tag === 0x65) {
          searchResult = ldapResult(protocolOp);
          break;
        }
      }
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
    return {
      host: input.host,
      port: input.port,
      ...(bindResult && { bindResult }),
      entries,
      ...(searchResult && { searchResult }),
    };
  } finally {
    try {
      connection.close();
    } catch { /* closed */ }
  }
}

// ─── SMB and Kerberos ─────────────────────────────────────────────────────

export async function smbSessionCheck(input: {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly run: (
    program: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}) {
  const connection = await Deno.connect({
    hostname: input.host,
    port: input.port,
  }).catch(() => undefined);
  const reachable = !!connection;
  try {
    connection?.close();
  } catch { /* closed */ }
  if (!reachable) return { reachable: false, method: "tcp" as const };
  let client: { exitCode: number; stdout: string; stderr: string };
  try {
    client = await input.run("smbclient", ["-N", "-L", input.host, "-g"]);
  } catch {
    return { reachable: true, method: "tcp" as const };
  }
  return {
    reachable: true,
    method: "smbclient" as const,
    exitCode: client.exitCode,
    stdout: client.stdout,
    stderr: client.stderr,
    nullSessionAccepted: client.exitCode === 0 &&
      /Disk\|Printer|Anonymous/i.test(client.stdout + client.stderr),
  };
}

export async function kerberosKdcCheck(input: {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}) {
  const started = Date.now();
  const connection = await Deno.connect({
    hostname: input.host,
    port: input.port,
  }).catch(() => undefined);
  const reachable = !!connection;
  try {
    connection?.close();
  } catch { /* closed */ }
  return {
    host: input.host,
    port: input.port,
    reachable,
    transport: "tcp" as const,
    durationMs: Date.now() - started,
  };
}

// ─── Email posture ────────────────────────────────────────────────────────

async function txt(name: string, timeoutMs: number) {
  const records = await Promise.race([
    Deno.resolveDns(name, "TXT"),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), timeoutMs)
    ),
  ]);
  return records.map((parts) => parts.join(""));
}

export async function emailDnsPosture(input: {
  readonly domain: string;
  readonly dkimSelectors: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}) {
  const result: Record<string, unknown> = { domain: input.domain };
  try {
    result.spf = (await txt(input.domain, input.timeoutMs))
      .filter((value) => /^v=spf1\b/i.test(value));
  } catch (error) {
    result.spf = [];
    result.spfError = error instanceof Error ? error.message : String(error);
  }
  try {
    result.dmarc = (await txt(`_dmarc.${input.domain}`, input.timeoutMs))
      .filter((value) => /^v=DMARC1\b/i.test(value));
  } catch (error) {
    result.dmarc = [];
    result.dmarcError = error instanceof Error ? error.message : String(error);
  }
  const dkim: Record<string, string[]> = {};
  for (const selector of input.dkimSelectors) {
    if (input.signal?.aborted) break;
    try {
      dkim[selector] = (await txt(
        `${selector}._domainkey.${input.domain}`,
        input.timeoutMs,
      )).filter((value) => /v=DKIM1/i.test(value));
    } catch {
      dkim[selector] = [];
    }
  }
  result.dkim = dkim;
  return result;
}

async function readSmtpLine(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
) {
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { done, value } = await Promise.race([
      reader.read(),
      new Promise<{ done: boolean; value?: Uint8Array }>((resolve) =>
        setTimeout(
          () => resolve({ done: true }),
          Math.max(50, deadline - Date.now()),
        )
      ),
    ]);
    if (done) break;
    text += new TextDecoder().decode(value, { stream: true });
    if (text.includes("\n")) break;
  }
  return text;
}

async function readSmtpResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
) {
  const lines: string[] = [];
  let code = -1;
  for (let index = 0; index < 32; index++) {
    const line = await readSmtpLine(reader, timeoutMs);
    if (!line) break;
    for (const part of line.split(/\r?\n/)) {
      if (!part) continue;
      lines.push(part);
      const match = /^(\d{3})([ -])/.exec(part);
      if (match) {
        code = Number(match[1]);
        if (match[2] === " ") return { code, lines };
      }
    }
  }
  return { code, lines };
}

async function smtpConversation(input: {
  readonly host: string;
  readonly port: number;
  readonly commands: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}) {
  const connection = await Deno.connect({
    hostname: input.host,
    port: input.port,
  }).catch(() => undefined);
  if (!connection) return;
  const reader = connection.readable.getReader();
  const writer = connection.writable.getWriter();
  const steps: { command?: string; code: number; lines: readonly string[] }[] =
    [];
  try {
    const banner = await readSmtpResponse(reader, input.timeoutMs);
    steps.push({ code: banner.code, lines: banner.lines });
    for (const command of input.commands) {
      if (input.signal?.aborted) break;
      await writeAll(
        writer,
        new TextEncoder().encode(`${command}\r\n`),
      );
      const response = await readSmtpResponse(reader, input.timeoutMs);
      steps.push({ command, code: response.code, lines: response.lines });
      if (response.code < 0) break;
    }
    return steps;
  } finally {
    reader.releaseLock();
    writer.releaseLock();
    try {
      connection.close();
    } catch { /* closed */ }
  }
}

export async function smtpPosture(input: {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly verifyUsers?: readonly string[];
  readonly relayRecipient?: string;
  readonly mailFrom?: string;
}) {
  const commands = ["EHLO sentinel.local"];
  for (const user of input.verifyUsers ?? []) commands.push(`VRFY ${user}`);
  if (input.relayRecipient) {
    commands.push(
      `MAIL FROM:<${input.mailFrom ?? "sentinel@example.invalid"}>`,
    );
    commands.push(`RCPT TO:<${input.relayRecipient}>`);
  }
  commands.push("QUIT");
  const steps = await smtpConversation({
    host: input.host,
    port: input.port,
    commands,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  });
  if (!steps) return;
  const relayIndex = input.relayRecipient
    ? steps.findIndex((step) => step.command?.startsWith("RCPT TO:") === true)
    : -1;
  return {
    host: input.host,
    port: input.port,
    banner: steps[0],
    steps,
    ...(relayIndex >= 0 && {
      relayAccepted: steps[relayIndex].code === 250 ||
        steps[relayIndex].code === 251,
    }),
  };
}
