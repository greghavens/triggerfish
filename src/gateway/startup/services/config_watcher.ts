/**
 * Debounced, serialized configuration reloads. Watch the parent directory
 * so an editor or config command can replace the YAML with a rename.
 *
 * @module
 */

import { dirname, resolve } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import type { SecretStore } from "../../../core/secrets/keychain/keychain.ts";
import { resolveConfigSecrets } from "../../../core/secrets/resolver.ts";

export type ConfigChangeCallback = (config: Record<string, unknown>) => void;

export interface ConfigWatcher {
  start(): void;
  stop(): void;
  onChange(callback: ConfigChangeCallback): () => void;
  getConfig(): Record<string, unknown> | undefined;
}

interface ConfigCandidate {
  readonly source: string;
  readonly isCurrent: () => boolean;
}

export interface ConfigWatcherOptions {
  readonly debounceMs?: number;
  readonly secretStore?: SecretStore;
  readonly read?: () => string;
  /** Publish only while the supplied snapshot is still current. */
  readonly apply?: (
    config: Record<string, unknown>,
    isCurrent: () => boolean,
    source: string,
  ) => Promise<boolean>;
  /** Failure messages deliberately omit raw config and exception text. */
  readonly onError?: (
    phase: "watch" | "load" | "apply",
    candidate?: ConfigCandidate,
  ) => void;
}

export function createConfigWatcher(
  filePath: string,
  debounceMs?: number | ConfigWatcherOptions,
  options?: ConfigWatcherOptions,
): ConfigWatcher {
  const settings = typeof debounceMs === "number"
    ? { ...options, debounceMs }
    : debounceMs ?? {};
  const path = resolve(filePath);
  const read = settings.read ?? (() => Deno.readTextFileSync(path));
  const callbacks = new Set<ConfigChangeCallback>();
  let currentConfig: Record<string, unknown> | undefined;
  let watcher: Deno.FsWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let pending = Promise.resolve();

  async function load(notify: boolean, version: number): Promise<void> {
    const active = () => watcher !== undefined && revision === version;
    if (!active()) return;
    let content: string;
    try {
      content = read();
    } catch {
      if (active()) settings.onError?.("load");
      return;
    }

    // An atomic rename can land before its filesystem event is delivered.
    const candidate: ConfigCandidate = {
      source: content,
      isCurrent() {
        try {
          return active() && read() === content;
        } catch {
          return false;
        }
      },
    };

    let config: Record<string, unknown>;
    try {
      const parsed = parseYaml(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Expected a configuration mapping");
      }
      const resolved = settings.secretStore
        ? await resolveConfigSecrets(parsed, settings.secretStore)
        : { ok: true, value: parsed };
      if (!resolved.ok) throw new Error("Could not resolve configuration");
      config = resolved.value as Record<string, unknown>;
    } catch {
      if (candidate.isCurrent()) settings.onError?.("load", candidate);
      return;
    }

    try {
      if (!candidate.isCurrent()) return;
      if (
        settings.apply &&
        !await settings.apply(config, candidate.isCurrent, content)
      ) return;
      if (!active()) return;
      currentConfig = config;
    } catch {
      if (candidate.isCurrent()) settings.onError?.("apply", candidate);
      return;
    }
    if (notify) {
      for (const callback of callbacks) {
        try {
          callback(config);
        } catch {
          // Ignore observer failures after a successful application.
        }
      }
    }
  }

  function schedule(notify: boolean, delay: number) {
    const version = ++revision;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      pending = pending.then(() => load(notify, version));
    }, delay);
  }

  async function watch(source: Deno.FsWatcher) {
    try {
      for await (const event of source) {
        if (watcher !== source) return;
        if (
          event.kind !== "access" && (
            event.flag === "rescan" ||
            event.paths.some((p) => resolve(p) === path)
          )
        ) schedule(true, settings.debounceMs ?? 500);
      }
    } catch {
      if (watcher === source) settings.onError?.("watch");
    } finally {
      if (watcher === source) watcher = undefined;
    }
  }

  return {
    start() {
      if (watcher) return;
      try {
        watcher = Deno.watchFs(dirname(path), { recursive: false });
        void watch(watcher);
        schedule(false, 0);
      } catch {
        settings.onError?.("watch");
      }
    },
    stop() {
      const source = watcher;
      watcher = undefined;
      ++revision;
      clearTimeout(timer);
      source?.close();
    },
    onChange(callback) {
      callbacks.add(callback);
      return () => callbacks.delete(callback);
    },
    getConfig: () => currentConfig,
  };
}
