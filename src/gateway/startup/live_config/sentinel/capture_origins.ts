/**
 * Live `sentinel.capture_origins` for web-fetch capture.
 *
 * Each fetch reads the accepted origin set once; an invalid list is
 * rejected with a WARN and the running set stays in place.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import { createLogger } from "../../../../core/logger/mod.ts";
import { sentinelCaptureOrigins } from "../../../../sentinel/native_capture.ts";
import { liveConfigRegistry } from "../live_config_registry.ts";
import { createLiveSection } from "../live_section.ts";

const readers = new WeakMap<TriggerFishConfig, () => ReadonlySet<string>>();
const log = createLogger("live-config");

/** Create and register the capture-origin section for one config. */
function registerCaptureOrigins(
  config: TriggerFishConfig,
): () => ReadonlySet<string> {
  const section = createLiveSection({
    name: "sentinel.capture_origins",
    keys: ["sentinel"],
    initial: config,
    build: (next) => sentinelCaptureOrigins(next.sentinel?.capture_origins),
    log,
  });
  liveConfigRegistry(config).track(section);
  return section.current;
}

/**
 * Reader for the live capture origins of this gateway config. Throws at
 * startup when the configured list is invalid, as before.
 */
export function liveSentinelCaptureOrigins(
  config: TriggerFishConfig,
): () => ReadonlySet<string> {
  let read = readers.get(config);
  if (!read) {
    read = registerCaptureOrigins(config);
    readers.set(config, read);
  }
  return read;
}
