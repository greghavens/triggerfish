/**
 * Live wiring of the messaging channels, and their reload on a config change.
 *
 * The gateway wires every configured channel through this reloader at
 * startup. On a config change, `applyChannelsChange(oldConfig, newConfig)`
 * diffs the `channels` section per channel and rewires only the channels
 * whose entry changed:
 *
 * - added: wired and connected like at startup
 * - removed: its open conversations are told, then it is disconnected and
 *   its routing, notification and tool registrations are removed
 * - reconfigured: the old adapter is disconnected and a new one is wired
 *   with the new adapter, owner identity, classification and routing state;
 *   its open conversations are told what changed
 *
 * Unchanged channels are not touched. Open sessions keep their session and
 * taint (`registerChannelState` shares the previous session store), so a
 * reload never lowers a taint; sessions opened afterwards use the new
 * settings. Owner trust stays in the gateway: the rewired channel's
 * `applyChannelOwnerTrust` uses the new owner identity for the next message.
 *
 * The reloader is a config-bus subscriber (see {@link subscribeChannelReloader}):
 * an invalid channel entry throws in `stage`, which rejects the whole
 * triggerfish.yaml before anything is rewired; `apply` does the rewire.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import type { TriggerFishConfig } from "../../../core/config.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { subscribeConfig } from "../services/config_bus.ts";
import type { ServiceAvailability } from "../../tools/defs/service_availability.ts";
import { detectChannelAvailability } from "./channel_availability.ts";
import { createChannelAdapterTracker } from "./channel_adapter_tracker.ts";
import type { ChannelAdapterTracker } from "./channel_adapter_tracker.ts";
import {
  buildChannelChangeNotice,
  CHANNEL_REMOVED_NOTICE,
} from "./channel_reload_notice.ts";
import {
  findChannelEntryProblems,
  isChannelMap,
  LIVE_CHANNEL_NAMES,
} from "./channel_reload_validation.ts";
import type {
  LiveChannelName,
  RawChannelEntry,
} from "./channel_reload_validation.ts";
import { DEFAULT_CHANNEL_WIRERS } from "./channel_wirers.ts";
import type { ChannelWirer } from "./channel_wirers.ts";
import type {
  ChannelAdapterFactories,
  ChannelWiringDeps,
} from "./channels_shared.ts";
import type { SignalDaemonState } from "./channels_signal.ts";

const log = createLogger("channel-reload");

/** What a channels config change did. */
export interface ChannelReloadOutcome {
  /** unchanged: no channel entry differs; rejected: nothing was touched. */
  readonly status: "unchanged" | "applied" | "rejected";
  /** The channels whose entry differs between the two configs. */
  readonly channels: readonly LiveChannelName[];
  /** Why the change was rejected (config keys only, never values). */
  readonly problems: readonly string[];
}

/** A config subscriber: applies the channels part of a config change. */
export type ChannelConfigSubscriber = (
  oldConfig: TriggerFishConfig,
  newConfig: TriggerFishConfig,
) => Promise<ChannelReloadOutcome>;

/** Dependencies of the channel reloader. */
export interface ChannelReloaderDeps {
  readonly chatSession: ChannelWiringDeps["chatSession"];
  readonly notificationService: ChannelWiringDeps["notificationService"];
  readonly channelAdapters: ChannelWiringDeps["channelAdapters"];
  /** Live service availability; its channel entries follow the config. */
  readonly serviceAvailability?: ServiceAvailability;
  /** Adapter constructor overrides (tests only). */
  readonly adapterFactories?: ChannelAdapterFactories;
  /** Channel wiring overrides (tests only). */
  readonly wirers?: Partial<Record<LiveChannelName, ChannelWirer>>;
}

/** The gateway's channel wiring, kept live across config changes. */
export interface ChannelReloader {
  /** The running signal-cli daemon, for shutdown (follows rewiring). */
  readonly daemonState: SignalDaemonState;
  /** Wire every configured channel at startup. */
  wireConfiguredChannels(config: TriggerFishConfig): Promise<void>;
  /** Subscriber for config changes; serialised, never throws. */
  readonly applyChannelsChange: ChannelConfigSubscriber;
}

/** Mutable state shared by the reloader's steps. */
interface ReloaderContext {
  readonly deps: ChannelReloaderDeps;
  readonly wiring: ChannelWiringDeps;
  readonly tracker: ChannelAdapterTracker;
  readonly wirers: Readonly<Record<LiveChannelName, ChannelWirer>>;
  signal: SignalDaemonState;
}

/** The raw entry for one channel, or undefined when absent. */
function channelEntry(
  config: TriggerFishConfig,
  name: LiveChannelName,
): unknown {
  const channels: unknown = config.channels;
  return isChannelMap(channels) ? channels[name] : undefined;
}

/** Channels whose entry differs between two configs. */
export function changedChannelNames(
  oldConfig: TriggerFishConfig,
  newConfig: TriggerFishConfig,
): LiveChannelName[] {
  return LIVE_CHANNEL_NAMES.filter((name) =>
    !isDeepStrictEqual(
      channelEntry(oldConfig, name),
      channelEntry(newConfig, name),
    )
  );
}

/** Every reason the new channels section cannot be applied. */
function findChannelsProblems(
  newConfig: TriggerFishConfig,
  changed: readonly LiveChannelName[],
): string[] {
  const channels: unknown = newConfig.channels;
  if (channels !== undefined && !isChannelMap(channels)) {
    return ["channels must be a map"];
  }
  return changed.flatMap((name) =>
    findChannelEntryProblems(name, channelEntry(newConfig, name))
  );
}

/** Wire one channel and keep its signal-cli daemon state. */
async function wireChannel(
  context: ReloaderContext,
  name: LiveChannelName,
  entry: RawChannelEntry,
): Promise<void> {
  const daemon = await context.wirers[name](entry, context.wiring);
  if (daemon) context.signal = daemon;
}

/** Send a notice to each open conversation through the live adapter. */
async function noticeConversations(
  context: ReloaderContext,
  name: LiveChannelName,
  content: string,
): Promise<void> {
  const conversations = context.tracker.conversations(name);
  const adapter = context.tracker.liveAdapter(name);
  if (!conversations.length) return;
  if (!adapter) {
    log.warn("Channel reload notice not sent: channel adapter not built yet", {
      operation: "noticeConversations",
      channel: name,
      conversations: conversations.length,
    });
    return;
  }
  await Promise.all(
    conversations.map((sessionId) =>
      adapter.send({ content, sessionId }).catch((err: unknown) =>
        log.error("Channel reload notice delivery failed", {
          operation: "noticeConversations",
          channel: name,
          sessionId,
          err,
        })
      )
    ),
  );
}

/** Stop the signal-cli daemon this gateway spawned, if any. */
function stopSignalDaemon(state: SignalDaemonState): void {
  try {
    state.handle?.child.kill("SIGTERM");
  } catch (err: unknown) {
    log.warn("Signal daemon stop failed during channel reload", {
      operation: "stopSignalDaemon",
      err,
    });
  }
  state.handle = null;
}

/** Disconnect a channel and remove its delivery and tool registrations. */
async function unwireChannel(
  context: ReloaderContext,
  name: LiveChannelName,
): Promise<void> {
  context.deps.notificationService.unregisterChannel(name);
  context.deps.channelAdapters.delete(name);
  const adapter = context.tracker.releaseAdapter(name);
  try {
    await adapter?.disconnect();
  } catch (err: unknown) {
    log.error("Channel disconnect failed during reload", {
      operation: "unwireChannel",
      channel: name,
      err,
    });
  }
  if (name === "signal") stopSignalDaemon(context.signal);
}

/** Tell a removed channel's conversations, then disconnect it. */
async function removeChannel(
  context: ReloaderContext,
  name: LiveChannelName,
): Promise<void> {
  await noticeConversations(context, name, CHANNEL_REMOVED_NOTICE);
  await unwireChannel(context, name);
  context.tracker.forgetConversations(name);
  log.info("Channel removed by config reload", {
    operation: "removeChannel",
    channel: name,
  });
}

/** Replace a channel's wiring, then tell its conversations what changed. */
async function rewireChannel(
  context: ReloaderContext,
  name: LiveChannelName,
  before: unknown,
  after: RawChannelEntry,
): Promise<void> {
  await unwireChannel(context, name);
  await wireChannel(context, name, after);
  log.info("Channel rewired by config reload", {
    operation: "rewireChannel",
    channel: name,
    added: !isChannelMap(before),
  });
  if (!isChannelMap(before)) return;
  const notice = buildChannelChangeNotice(before, after);
  await noticeConversations(context, name, notice);
}

/** Apply one changed channel entry (add, remove or reconfigure). */
function reloadChannel(
  context: ReloaderContext,
  name: LiveChannelName,
  before: unknown,
  after: unknown,
): Promise<void> {
  return isChannelMap(after)
    ? rewireChannel(context, name, before, after)
    : removeChannel(context, name);
}

/** Apply every changed channel; a failing channel does not stop the rest. */
async function reloadChangedChannels(
  context: ReloaderContext,
  oldConfig: TriggerFishConfig,
  newConfig: TriggerFishConfig,
  changed: readonly LiveChannelName[],
): Promise<void> {
  for (const name of changed) {
    try {
      await reloadChannel(
        context,
        name,
        channelEntry(oldConfig, name),
        channelEntry(newConfig, name),
      );
    } catch (err: unknown) {
      log.error("Channel rewire failed during config reload", {
        operation: "reloadChangedChannels",
        channel: name,
        err,
      });
    }
  }
}

/** Update the channel entries of the live service availability. */
function refreshChannelAvailability(
  context: ReloaderContext,
  config: TriggerFishConfig,
): void {
  if (!context.deps.serviceAvailability) return;
  Object.assign(
    context.deps.serviceAvailability,
    detectChannelAvailability(config),
  );
}

/** Validate, then rewire the changed channels. */
async function applyChannelsChangeNow(
  context: ReloaderContext,
  oldConfig: TriggerFishConfig,
  newConfig: TriggerFishConfig,
): Promise<ChannelReloadOutcome> {
  const changed = changedChannelNames(oldConfig, newConfig);
  if (!changed.length) {
    return { status: "unchanged", channels: [], problems: [] };
  }
  const problems = findChannelsProblems(newConfig, changed);
  if (problems.length) {
    log.warn("Channels config change rejected; running channels unchanged", {
      operation: "applyChannelsChange",
      channels: changed,
      problems,
    });
    return { status: "rejected", channels: changed, problems };
  }
  await reloadChangedChannels(context, oldConfig, newConfig, changed);
  refreshChannelAvailability(context, newConfig);
  return { status: "applied", channels: changed, problems: [] };
}

/** Wire every configured channel in startup order. */
async function wireConfiguredChannels(
  context: ReloaderContext,
  config: TriggerFishConfig,
): Promise<void> {
  for (const name of LIVE_CHANNEL_NAMES) {
    const entry = channelEntry(config, name);
    if (isChannelMap(entry)) await wireChannel(context, name, entry);
  }
}

/** The signal daemon state, following whichever wiring is current. */
function currentDaemonState(context: ReloaderContext): SignalDaemonState {
  return {
    get handle() {
      return context.signal.handle;
    },
    set handle(handle) {
      context.signal.handle = handle;
    },
  };
}

/** Run config changes one at a time, in arrival order. */
function serialise(apply: ChannelConfigSubscriber): ChannelConfigSubscriber {
  let queue: Promise<unknown> = Promise.resolve();
  return (oldConfig, newConfig) => {
    const run = queue.then(() => apply(oldConfig, newConfig));
    queue = run.catch(() => undefined);
    return run;
  };
}

/** Create the gateway's channel reloader. */
export function createChannelReloader(
  deps: ChannelReloaderDeps,
): ChannelReloader {
  const tracker = createChannelAdapterTracker(deps.adapterFactories);
  const context: ReloaderContext = {
    deps,
    tracker,
    wiring: {
      chatSession: deps.chatSession,
      notificationService: deps.notificationService,
      channelAdapters: deps.channelAdapters,
      adapterFactories: tracker.factories,
    },
    wirers: { ...DEFAULT_CHANNEL_WIRERS, ...deps.wirers },
    signal: { handle: null },
  };
  return {
    daemonState: currentDaemonState(context),
    wireConfiguredChannels: (config) => wireConfiguredChannels(context, config),
    applyChannelsChange: serialise((oldConfig, newConfig) =>
      applyChannelsChangeNow(context, oldConfig, newConfig)
    ),
  };
}

/**
 * Config-bus stage for `channels`: throw when any changed channel entry is
 * invalid, which rejects the whole file before anything is rewired.
 */
export function stageChannelsChange(
  previous: Readonly<TriggerFishConfig>,
  next: Readonly<TriggerFishConfig>,
): undefined {
  const changed = changedChannelNames(previous, next);
  if (!changed.length) return undefined;
  const problems = findChannelsProblems(next, changed);
  if (problems.length) {
    throw new Error(`Channels config invalid: ${problems.join("; ")}`);
  }
  return undefined;
}

/**
 * Subscribe a channel reloader to the live configuration: channel
 * validation runs in `stage`, the rewire in `apply`. Returns the
 * unsubscribe function.
 */
export function subscribeChannelReloader(
  config: TriggerFishConfig,
  reloader: Pick<ChannelReloader, "applyChannelsChange">,
): () => void {
  return subscribeConfig(config, {
    name: "channels",
    stage: stageChannelsChange,
    apply: async (previous, next) => {
      await reloader.applyChannelsChange(previous, next);
    },
  });
}
