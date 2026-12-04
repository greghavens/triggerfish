<script lang="ts">
  let { label, expanded, disabled = false, onclick }: {
    label: string; expanded: boolean; disabled?: boolean; onclick: () => void;
  } = $props();
</script>

<h3>
  <button type="button" aria-expanded={expanded} {disabled} {onclick}>
    <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>{label}
  </button>
</h3>

<style>
  h3 { margin: 0; border-top: 1px solid var(--border); }
  button {
    width: 100%; padding: 8px 4px; display: flex; gap: 8px; align-items: center;
    font-size: 13px; font-weight: 600; text-align: left; color: var(--fg);
  }
  span { color: var(--fg2); width: 12px; }
  button:hover, button:focus-visible { color: var(--accent); }
  button:disabled { color: var(--fg2); }
</style>
