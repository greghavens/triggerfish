<script lang="ts">
  import type { LogEntry } from "../../lib/types.js";
  import { formatTime } from "../../lib/utils/formatTime.js";

  interface Props {
    entry: LogEntry;
  }

  let { entry }: Props = $props();

  const levelColor = $derived(
    entry.level === "ERROR"
      ? "var(--status-red)"
      : entry.level === "WARN"
        ? "var(--status-yellow)"
        : entry.level === "INFO"
          ? "var(--status-green)"
          : "var(--fg2)",
  );
</script>

<div class="log-line" data-level={entry.level}>
  <span class="log-ts">{formatTime(entry.timestamp)}</span>
  <span class="log-level" style:color={levelColor}>{entry.level}</span>
  <span class="log-source">{entry.source}</span>
  <span class="log-msg">{entry.message}</span>
</div>

<style>
  .log-line {
    display: grid;
    grid-template-columns: 9ch 5ch minmax(6ch, 16ch) minmax(0, 1fr);
    gap: var(--space-2);
    align-items: baseline;
    padding: var(--space-1) var(--screen-inset);
    font: var(--text-meta)/var(--leading-body) var(--font-mono);
    border-bottom: 1px solid var(--border);
  }
  .log-ts { color: var(--fg2); font-variant-numeric: tabular-nums; }
  .log-level { font-weight: 600; }
  .log-source, .log-msg { overflow-wrap: anywhere; }
  .log-source { color: var(--fg2); }
  @container (max-width: 30rem) {
    .log-line { grid-template-columns: 9ch 5ch minmax(0, 1fr); }
    .log-msg { grid-column: 1 / -1; }
  }
</style>
