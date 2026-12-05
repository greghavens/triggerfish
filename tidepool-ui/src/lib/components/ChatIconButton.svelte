<script lang="ts">
  import Icon from "./Icon.svelte";
  let { icon, label, onclick, disabled = false }: {
    icon: string; label: string; onclick: () => void; disabled?: boolean;
  } = $props();
</script>

<button type="button" aria-label={label} title={label} {onclick} {disabled}><Icon name={icon} size={15} /></button>

<style>
  button { display: inline-grid; place-items: center; min-width: var(--target-min); min-height: var(--target-min); padding: 0;
    color: var(--fg2); background: transparent; border: 0; border-radius: var(--radius-sm); }
  button:hover:enabled, button:focus-visible { color: var(--accent); background: var(--bg3); }
  button:disabled { opacity: var(--disabled-opacity, .45); }
  @media (pointer: coarse) { button { min-width: var(--control-height); min-height: var(--control-height); } }
</style>
