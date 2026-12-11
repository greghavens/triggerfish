/**
 * Session-scoped environment variables for Code sandbox commands.
 *
 * Mirrors the upstream `session.environment` operation (PUT
 * `/api/session/:sessionID/environment`, `{ variables }`, no content): the
 * owner replaces the whole variable set for one session, and later shell
 * commands of that session use it. An empty set restores the baseline.
 *
 * Upstream replaces the entire local process environment. Here the variables
 * are added on top of the fixed Code sandbox environment, and only a narrow,
 * vetted set of locale, time zone and reproducible-build variables is
 * accepted. Anything that selects a path, loader, proxy, credential,
 * interpreter, toolchain flag or mount is refused rather than ignored.
 * Values are passed to the sandboxed process as data and never as shell text.
 *
 * The running gateway keeps the set in memory, keyed by the Code session's
 * stable identity within its classified repository. A move preserves it, a
 * fork starts empty, and deletion or gateway restart clears it.
 *
 * @module
 */

import { JAIL_COMMAND_ENVIRONMENT_KEYS } from "../exec/jail_command.ts";

/** Owner Code RPC name matching the upstream session environment endpoint. */
export const codeSessionEnvironmentActions = new Set(["session.environment"]);

export type CodeSessionEnvironment = Readonly<Record<string, string>>;

/** An environment problem that is safe to show to the owner. */
export class CodeSessionEnvironmentError extends Error {
  override name = "CodeSessionEnvironmentError";
}

const maximumValueLength = 64;

const locale =
  /^(?:C|POSIX|[a-z]{2,3}(?:_[A-Z]{2})?)(?:\.[A-Za-z0-9-]{1,16})?(?:@[a-z]{1,16})?$/;
const values: Readonly<Record<string, (value: string) => boolean>> = {
  LANG: (value) => locale.test(value),
  LANGUAGE: (value) =>
    value.split(":").length <= 8 &&
    value.split(":").every((part) =>
      /^(?:C|[a-z]{2,3}(?:_[A-Z]{2})?)$/.test(part)
    ),
  LC_ALL: (value) => locale.test(value),
  LC_COLLATE: (value) => locale.test(value),
  LC_CTYPE: (value) => locale.test(value),
  LC_MESSAGES: (value) => locale.test(value),
  LC_MONETARY: (value) => locale.test(value),
  LC_NUMERIC: (value) => locale.test(value),
  LC_TIME: (value) => locale.test(value),
  // Zone names only: a leading ':' or '/' would name a file.
  TZ: (value) =>
    /^[A-Za-z][A-Za-z0-9_+-]{0,31}(?:\/[A-Za-z0-9][A-Za-z0-9_+-]{0,31}){0,2}$/
      .test(value),
  SOURCE_DATE_EPOCH: (value) => /^\d{1,11}$/.test(value),
  NO_COLOR: (value) => value === "1",
  CI: (value) => ["true", "false", "1", "0"].includes(value),
};

/** Variables the sandbox controls; named explicitly in the refusal. */
const sandboxControlled =
  /^(?:PATH|HOME|TMPDIR|TMP|TEMP|PWD|SHELL|USER|LOGNAME|TERM|IFS|ENV|BASH_ENV|CDPATH|LD_\w*|DYLD_\w*|GCONV_PATH|LOCPATH|NLSPATH|TZDIR|MALLOC_\w*|GLIBC_\w*|\w*_PROXY|\w*_proxy|PROXY_\w*|SSL_\w*|CURL_\w*|REQUESTS_\w*|NODE_\w*|NPM_\w*|npm_\w*|DENO_\w*|GO\w*|CGO_\w*|CC|CXX|CFLAGS|CXXFLAGS|CPPFLAGS|LDFLAGS|PYTHON\w*|PIP_\w*|RUST\w*|CARGO_\w*|GIT_\w*|SSH_\w*|GPG_\w*|AWS_\w*|GITHUB_\w*|\w*TOKEN\w*|\w*SECRET\w*|\w*PASSWORD\w*|\w*KEY\w*|\w*CREDENTIAL\w*)$/;

for (const key of JAIL_COMMAND_ENVIRONMENT_KEYS) {
  if (!Object.hasOwn(values, key)) throw Error("Unvetted sandbox variable.");
}

/**
 * Validate a complete replacement set. Throws a displayable error naming the
 * first unsupported variable; values are never echoed.
 */
export function parseCodeSessionEnvironment(
  input: unknown,
): CodeSessionEnvironment {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CodeSessionEnvironmentError(
      "Provide the session environment as variable names and string values.",
    );
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > JAIL_COMMAND_ENVIRONMENT_KEYS.length) {
    throw new CodeSessionEnvironmentError(
      "The session environment has too many variables.",
    );
  }
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
      throw new CodeSessionEnvironmentError(
        "Environment variable names use letters, digits and underscores.",
      );
    }
    if (!JAIL_COMMAND_ENVIRONMENT_KEYS.includes(key)) {
      throw new CodeSessionEnvironmentError(
        sandboxControlled.test(key)
          ? `${key} is controlled by the Code sandbox and cannot be set.`
          : `${key} is not a supported Code session environment variable. Supported: ${
            JAIL_COMMAND_ENVIRONMENT_KEYS.join(", ")
          }.`,
      );
    }
    if (
      typeof value !== "string" || !value ||
      value.length > maximumValueLength || !values[key](value)
    ) {
      throw new CodeSessionEnvironmentError(`Unsupported value for ${key}.`);
    }
    result[key] = value;
  }
  return Object.freeze(result);
}

function environmentScope(channel: string) {
  const [namespace, project, worktree, classification, session, extra] = channel
    .split(":");
  if (
    namespace !== "coding" || !project || !worktree || !classification ||
    !session || extra !== undefined
  ) throw Error("Invalid Code session scope.");
  // An authorized move changes the published worktree pointer, not the session identity.
  return `${project}:${classification}:${session}`;
}

/** One gateway instance owns the ephemeral Code session environment. */
export function createCodeSessionEnvironments() {
  const entries = new Map<string, CodeSessionEnvironment>();
  return {
    read(channel: string): CodeSessionEnvironment {
      return entries.get(environmentScope(channel)) ?? {};
    },
    replace(channel: string, variables: CodeSessionEnvironment): void {
      const scope = environmentScope(channel);
      const value = parseCodeSessionEnvironment(variables);
      if (Object.keys(value).length) entries.set(scope, value);
      else entries.delete(scope);
    },
    purge(channel: string): void {
      entries.delete(environmentScope(channel));
    },
  };
}
