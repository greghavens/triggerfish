<script lang="ts">
  import type { StatusColor } from "../types.js";

  interface Props {
    color: StatusColor;
    size?: number;
  }

  let { color, size = 8 }: Props = $props();
</script>

<span
  class="status-dot"
  style:width="{size}px"
  style:height="{size}px"
  style:--dot-color="var(--status-{color})"
></span>

<style>
  .status-dot {
    display: inline-block;
    border-radius: 50%;
    background: var(--dot-color);
    flex-shrink: 0;
  }
</style>
