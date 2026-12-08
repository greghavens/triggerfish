/**
 * Topic dispatcher for the network (Tor egress) surface.
 *
 * Routes Tidepool WebSocket messages to the Tor network controller:
 * status reads, enable/disable toggles, and circuit rotation.
 *
 * @module
 */

import type { TopicHandler } from "./host_types.ts";
import type { TorNetworkController } from "../../../gateway/startup/services/tor_network.ts";
import { reply } from "./host_dispatch_simple.ts";

/** Create a topic handler for the network screen surface. */
export function createNetworkTopicDispatcher(
  controller: TorNetworkController,
): TopicHandler {
  return (message, socket) => {
    const action = message.action as string;

    if (action === "status" || action === "subscribe") {
      reply(
        socket,
        controller.statusView() as unknown as Record<string, unknown>,
      );
    } else if (action === "enable") {
      void controller.enable().then((result) => {
        reply(
          socket,
          result.ok ? { topic: "network", type: "tor_ack", enabled: true } : {
            topic: "network",
            type: "error",
            message: result.error ?? "Tor could not be enabled.",
          },
        );
      });
    } else if (action === "disable") {
      void controller.disable().then((result) => {
        reply(
          socket,
          result.ok ? { topic: "network", type: "tor_ack", enabled: false } : {
            topic: "network",
            type: "error",
            message: result.error ?? "Tor could not be disabled.",
          },
        );
      });
    } else if (action === "newnym") {
      void controller.newnym().then((result) => {
        reply(
          socket,
          result.ok
            ? { topic: "network", type: "tor_ack", circuit: "rotated" }
            : {
              topic: "network",
              type: "error",
              message: result.error ?? "Circuit rotation failed.",
            },
        );
      });
    }
  };
}
