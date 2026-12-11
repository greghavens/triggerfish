/**
 * Tool definition types for prompt-based tool calling.
 *
 * Extracted into core so that tool modules, integrations, and the agent
 * orchestrator can all depend on these types without circular imports.
 *
 * @module
 */

import type { ClassificationLevel } from "./classification.ts";

/** Connector and method identity assigned by trusted MCP discovery. */
export interface McpToolTarget {
  /** Live connection identity when assigned by the MCP registry. */
  readonly connectionId?: string;
  /** Fingerprints assigned by discovery from the remote schema and the owner grant. */
  readonly definitionDigest?: string;
  readonly exactArgumentsDigest?: string;
  readonly serverId: string;
  readonly toolName: string;
}

/** A tool definition for prompt-based tool calling. */
export interface ToolDefinition {
  /** A trusted implementation revision for replaceable tools. */
  readonly bindingRevision?: string;
  readonly mcpTarget?: McpToolTarget;
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<
    Record<string, {
      readonly type: string;
      readonly description: string;
      readonly required?: boolean;
      readonly default?: string | number | boolean;
      readonly items?: Readonly<Record<string, unknown>>;
      readonly enum?: readonly string[];
      readonly minLength?: number;
    }>
  >;
}

export interface SentinelWebCaptureMetadata {
  readonly origin: string;
  readonly method: "GET";
  readonly status: number;
  readonly startedAt: string;
}

export interface BrowserFileTransfer {
  readonly files: readonly { readonly name: string; readonly base64: string }[];
  readonly current: () => boolean;
  readonly authorize: () => Promise<boolean>;
}

export interface ToolExecutionContext {
  readonly askSystemOne?: import("./system_one.ts").AskSystemOne;
  /** Ask the initiating authenticated owner to mark an immutable browser image. */
  readonly annotateBrowserPage?: (
    image: import("./browser_annotation.ts").BrowserAnnotationImage,
    current: () => boolean,
  ) => Promise<
    | readonly import("./browser_annotation.ts").BrowserAnnotationMark[]
    | undefined
  >;
  /** Snapshot source-authorized workspace bytes for one exact browser document. */
  readonly prepareBrowserFiles?: (
    paths: readonly string[],
    url: string,
  ) => Promise<BrowserFileTransfer>;
  readonly signal?: AbortSignal;
  /** Live owner, tool and profile authority for a managed browser operation spanning calls. */
  readonly isBrowserSessionCurrent?: () => boolean;
  readonly browserSessionScope?: object;
  /** Re-read the exact owner browser profile watermark at the protected storage operation. */
  readonly reauthorizeBrowserProfile?: () => Promise<boolean>;
  /** Review the actual screenshot and route it to the session-authorized model. */
  readonly describeBrowserPage?: (
    prompt: string,
    screenshot: string,
    isPageCurrent: () => boolean,
  ) => Promise<string>;
  /** Fence paginated output to its source permission, independently of the invocation's lifetime. */
  readonly bindResponseSource?: (
    isCurrent: () => boolean,
    reauthorize?: () => Promise<boolean>,
  ) => void;
  readonly preserveExactArguments?: boolean;
  /** Record an access denial before the private implementation was entered. */
  readonly onDispatchDenied?: () => void;
  /** Receive caller-visible text. Return true only when delivery advances pagination. */
  readonly onResultDelivered?: (accept: (text: string) => boolean | void) => void;
  /** Live result authority after the private handler invocation has ended. */
  readonly isResultDeliveryCurrent?: () => boolean;
  /** Revalidate the exact one-use scoped approval before a handler applies effects. */
  readonly scopedApprovalCurrent?: (args: Readonly<Record<string, unknown>>) => Promise<boolean>;
  /** Check concrete arguments after trusted secret substitution and before dispatch. */
  readonly authorizeResolvedArguments?: (
    args: Record<string, unknown>,
  ) => Promise<boolean>;
  /** Persist a tool response only after POST permits its exact projection. */
  readonly afterApprovedResponse?: (
    persist: (text: string) => Promise<void>,
  ) => void;
  /** Revalidate the tool binding immediately before entering the handler. */
  readonly isDispatchCurrent?: () => boolean;
  /** Dispatch an individual workflow step with the calling session's policy. */
  readonly dispatchWorkflowStep?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    mcpTarget?: McpToolTarget,
  ) => Promise<string>;
  /** Root authorization for canonical workspace-relative candidate paths. */
  readonly classifyWorkspaceRead?: (path: string) => ClassificationLevel | null;
  readonly todoAuthorization?: { readonly readCeiling: ClassificationLevel };
  /** Maximum classification accepted on each hop of a fetch. */
  readonly webReadCeiling?: ClassificationLevel;
  /** Narrow Code authority for the optional public web_fetch question. */
  readonly webDocumentation?: {
    readonly authorize: (url: string) => Promise<boolean>;
    readonly current: () => boolean;
  };
  readonly allowSentinelCapture?: boolean;
  /** Stage a sanitized web observation for publication after its tool response passes POST. */
  readonly stageSentinelCapture?: (
    observation: SentinelWebCaptureMetadata,
    publish: (isCurrent: () => boolean) => Promise<void>,
  ) => Promise<void>;
  readonly isCurrentInteractiveOwner?: () => boolean;
  /** Trusted parent-session authority for a specifically selected subagent model. */
  readonly subagentAuthority?: {
    readonly classification: ClassificationLevel;
    readonly isCurrent: () => boolean;
  };
  readonly ownerSessionId?: string;
  readonly toolApprovalRequestId?: string;
  readonly reauthorizeOwnerApproval?: () => Promise<boolean>;
  readonly authorizeRecursiveSearchFile?: (
    workspaceRelativePath: string,
  ) => Promise<{ path: string; classification: ClassificationLevel } | null>;
  readonly classifyRecursiveSearchResponse?: (
    level: ClassificationLevel,
  ) => void;
}

/** Handler that executes a tool call and returns the result text. */
export type ToolExecutor = ((
  name: string,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
) => Promise<string>) & { readonly getWorkingDirectory?: () => string };
