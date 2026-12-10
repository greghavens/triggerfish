/**
 * Prepare a classified file transfer without giving Chromium a host path.
 * @module
 */

import { basename, resolve } from "@std/path";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../../core/types/classification.ts";
import type { SessionState } from "../../core/types/session.ts";
import type { BrowserFileTransfer } from "../../core/types/tool.ts";
import {
  redactCredentialText,
  redactSecretValue,
} from "../../core/logger/redactor.ts";
import {
  attachmentPath,
  pinAttachment,
} from "../../exec/attachment_identity.ts";
import { attachmentLimit } from "../../exec/sandbox/attachment_file.ts";
import { createFilesystemSandbox } from "../../exec/sandbox/client.ts";
import type { OrchestratorConfig } from "../orchestrator/orchestrator_config.ts";
import {
  authorizeSavedToolCalls,
  enforcePostToolResponse,
} from "./security_pipeline.ts";

function refuse(): never {
  throw new Error("Workspace file transfer unavailable.");
}

function rejectPrivateBytes(bytes: Buffer, text: string) {
  if (
    bytes.subarray(0, 16).toString() === "SQLite format 3\0" ||
    /-----BEGIN [^\r\n-]*PRIVATE KEY(?: BLOCK)?-----|\b(?:password|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*\S/i
      .test(text) ||
    redactCredentialText(text) !== text
  ) refuse();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return;
  }
  if (
    typeof json === "object" &&
    !isDeepStrictEqual(json, redactSecretValue(json))
  ) refuse();
}

export async function prepareWorkspaceBrowserFiles(
  paths: readonly string[],
  url: string,
  config: OrchestratorConfig,
  session: SessionState,
  signal: AbortSignal,
  enabled: () => boolean,
): Promise<BrowserFileTransfer> {
  const workspace = config.getWorkspacePath?.();
  const classifier = config.pathClassifier, domains = config.domainClassifier;
  const taint = config.getSessionTaint?.() ?? session.taint;
  if (
    !workspace || !classifier || !domains || !enabled() ||
    !paths.length || paths.length > 8 || !paths.every(attachmentPath) ||
    new Set(paths).size !== paths.length ||
    new Set(paths.map((p) => basename(p))).size !== paths.length
  ) refuse();
  const logicalReads = paths.map((path) => ({
    name: "read_file",
    args: { path },
  }));
  const logicalAllowed = () =>
    authorizeSavedToolCalls(logicalReads, config, session, undefined, signal);
  if (!await logicalAllowed() || !enabled()) refuse();
  const sources = paths.map((relative) => {
    const pinned = pinAttachment(workspace, relative);
    return {
      relative,
      ...pinned,
      level: classifier.classifyRealPath(pinned.absolute).classification,
    };
  });
  const current = () => {
    try {
      return !signal.aborted && enabled() &&
        config.getWorkspacePath?.() === workspace &&
        (config.getSessionTaint?.() ?? session.taint) === taint &&
        domains.classify(url).classification === taint &&
        sources.every((s) => {
          const fresh = pinAttachment(workspace, s.relative);
          return s.stamp === fresh.stamp && s.absolute === fresh.absolute &&
            canFlowTo(s.level, taint) &&
            classifier.classifyRealPath(s.absolute).classification ===
              s.level &&
            canFlowTo(
              classifier.classifyRealPath(resolve(workspace, s.relative))
                .classification,
              taint,
            );
        });
    } catch {
      return false;
    }
  };
  const exactConfig = {
    ...config,
    pathClassifier: {
      classify: classifier.classifyRealPath.bind(classifier),
      classifyRealPath: classifier.classifyRealPath.bind(classifier),
    },
  };
  const reads = sources.map((s) => ({
    name: "read_file",
    args: { path: s.absolute },
  }));
  const permitsReads = async () =>
    current() && await logicalAllowed() && current() &&
    await authorizeSavedToolCalls(
      reads,
      exactConfig,
      session,
      undefined,
      signal,
    ) && current();
  if (!await permitsReads()) refuse();
  const sandbox = createFilesystemSandbox({
    resolveWorkspacePath: () => workspace,
  });
  const files: { name: string; base64: string }[] = [];
  const reviews: {
    content: string;
    metadata: {
      source_classification: ClassificationLevel;
      content_digest: string;
      byte_length: number;
    };
  }[] = [];
  try {
    let budget = attachmentLimit;
    for (const source of sources) {
      if (!current()) refuse();
      const read = await sandbox.request({
        id: "",
        op: "read_attachment",
        args: { path: source.relative, stamp: source.stamp, budget },
      });
      if (!read.ok || typeof read.result !== "string" || !current()) refuse();
      const base64 = read.result;
      const bytes = Buffer.from(base64, "base64");
      if (bytes.length > budget || bytes.toString("base64") !== base64) {
        refuse();
      }
      budget -= bytes.length;
      const text = bytes.toString("utf8");
      rejectPrivateBytes(bytes, text);
      const name = basename(source.relative);
      const content = JSON.stringify({ name, base64, text });
      reviews.push({
        content,
        metadata: {
          source_classification: source.level,
          content_digest: createHash("sha256").update(bytes).digest("hex"),
          byte_length: bytes.length,
        },
      });
      files.push({ name, base64 });
    }
  } finally {
    sandbox.shutdown();
  }
  async function authorize() {
    if (!await permitsReads()) return false;
    for (const { content, metadata } of reviews) {
      const post = await enforcePostToolResponse("read_file", config, session, {
        resultText: content,
        blocked: false,
      });
      if (post.blocked || post.resultText !== content || !current()) {
        return false;
      }
      const route = {
        ...metadata,
        operation: "browser_file_transfer",
        destination: url,
        target_classification: taint,
      };
      const verdict = await config.hookRunner.evaluateHook("PRE_OUTPUT", {
        session: { ...session, taint },
        input: { ...route, content },
        auditInput: route,
      });
      if (!verdict.allowed || verdict.action !== "ALLOW" || !current()) {
        return false;
      }
    }
    return true;
  }
  return { files, current, authorize };
}
