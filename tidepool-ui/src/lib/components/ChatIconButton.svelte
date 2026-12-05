<script lang="ts">
  import Icon from "./Icon.svelte";
  let { icon, label, onclick, disabled = false, ariaDisabled, pressed }: {
    icon: string; label: string; onclick: () => void; disabled?: boolean; ariaDisabled?: boolean; pressed?: boolean;
  } = $props();
</script>

<button type="button" aria-label={label} title={label} aria-pressed={pressed} aria-disabled={ariaDisabled} {onclick} {disabled}><Icon name={icon} size={15} /></button>

<style>
  button { display: inline-grid; place-items: center; min-width: var(--target-min); min-height: var(--target-min); padding: 0;
    color: var(--fg2); background: transparent; border: 0; border-radius: var(--radius-sm); }
  button:hover:enabled, button:focus-visible, button[aria-pressed="true"] { color: var(--accent); background: var(--bg3); }
  button:disabled, button[aria-disabled="true"]:not([aria-pressed="true"]) { opacity: var(--disabled-opacity, .45); }
  @media (pointer: coarse) { button { min-width: var(--control-height); min-height: var(--control-height); } }
</style>
