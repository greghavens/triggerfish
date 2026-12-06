/**
 * Settings store — sections and active tab.
 */

import type { SettingsSection } from "../types.js";
import { isConnected, onTopic, send } from "./websocket.svelte.js";

/** Available settings sections. */
export const SECTIONS: readonly SettingsSection[] = [
  "general",
  "providers",
  "channels",
  "classification",
  "scheduler",
  "integrations",
  "advanced",
];

export const settingsLabels: Record<SettingsSection, string> = {
    general: "General",
    providers: "LLM Providers",
    channels: "Channels",
    classification: "Classification",
    scheduler: "Scheduler",
    integrations: "Integrations",
    advanced: "Advanced",
  };

/** Currently active section. */
let _activeSection: SettingsSection = $state("general");

/** Current section data. */
let _sectionData: Record<string, unknown> | null = $state(null);

/** Loading state. */
let _loading: boolean = $state(false);
let _honestyReviewPending = $state(false);
let _honestyReviewError = $state("");

export function getHonestyReviewPending() {
  return _honestyReviewPending;
}

export function getHonestyReviewError() {
  return _honestyReviewError;
}

export function setHonestyReview(enabled: boolean) {
  if (_honestyReviewPending || !isConnected()) return;
  _honestyReviewPending = true;
  _honestyReviewError = "";
  send({
    topic: "settings",
    action: "update",
    payload: { section: "general", values: { honestyReviewEnabled: enabled } },
  });
}

/** Get the currently active section. */
export function getActiveSection(): SettingsSection {
  return _activeSection;
}

/** Get the current section data. */
export function getSectionData(): Record<string, unknown> | null {
  return _sectionData;
}

/** Get the loading state. */
export function getLoading(): boolean {
  return _loading;
}

/** Request a settings section. */
export function requestSection(section: SettingsSection): void {
  _activeSection = section;
  _loading = true;
  send({
    topic: "settings",
    action: "get_section",
    payload: { section },
  });
}

function handleMessage(msg: Record<string, unknown>): void {
  if (msg.type === "update_result" && msg.section === "general" && _honestyReviewPending) {
    _honestyReviewPending = false;
    if (msg.valid === true && typeof msg.honestyReviewEnabled === "boolean") {
      if (_activeSection === "general" && _sectionData) {
        _sectionData.honestyReviewEnabled = msg.honestyReviewEnabled;
      }
    } else {
      _honestyReviewError = "Could not save honesty review. Reopen Settings and try again.";
    }
  }
  if (msg.type === "section_data" && msg.section === _activeSection) {
    _loading = false;
    _sectionData = msg.data as Record<string, unknown>;
    if (_activeSection === "general") _honestyReviewError = "";
  }
}

onTopic("settings", handleMessage);
onTopic("shell", (msg) => {
  if (msg.type === "ws_disconnected" && _honestyReviewPending) {
    _honestyReviewPending = false;
    _honestyReviewError = "Could not confirm the change. Reopen Settings to check.";
  }
});
