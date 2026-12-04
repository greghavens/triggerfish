<script lang="ts">
  import type { ClassificationLevel } from "../types.js";

  interface Props {
    level: ClassificationLevel;
    small?: boolean;
  }

  let { level, small = false }: Props = $props();
</script>

<span
  class="taint-badge"
  class:small
  data-level={level}
>
  {level}
</span>

<style>
  .taint-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px var(--space-2);
    border-radius: var(--radius);
    font-size: var(--text-meta);
    font-weight: 600;
    letter-spacing: 0.5px;
    text-transform: uppercase;
    white-space: nowrap;
  }

  .small {
    padding: 1px var(--space-1);
    font-size: var(--text-meta);
  }

  .taint-badge[data-level="PUBLIC"] {
    background: var(--accent-dim);
    color: var(--taint-public);
  }

  .taint-badge[data-level="INTERNAL"] {
    background: var(--surface-warning);
    color: var(--taint-internal);
  }

  .taint-badge[data-level="CONFIDENTIAL"] {
    background: var(--surface-confidential);
    color: var(--taint-confidential);
  }

  .taint-badge[data-level="RESTRICTED"] {
    background: var(--surface-danger);
    color: var(--taint-restricted);
  }
</style>
