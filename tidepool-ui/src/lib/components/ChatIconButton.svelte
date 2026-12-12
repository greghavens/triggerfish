<script lang="ts">
  import Icon from "./Icon.svelte";
  let { icon, label, text, onclick, disabled = false, ariaDisabled, pressed }: {
    icon?: string; label: string; text?: string; onclick: () => void; disabled?: boolean; ariaDisabled?: boolean; pressed?: boolean;
  } = $props();
</script>

<button type="button" class:text={!icon} aria-label={label} title={label} aria-pressed={pressed} aria-disabled={ariaDisabled} {onclick} {disabled}>
  {#if icon}<Icon name={icon} size={15} />{:else}{text ?? label}{/if}
</button>

<style>
  button { display: inline-grid; place-items: center; min-width: var(--target-min); min-height: var(--target-min); padding: 0;
    color: var(--fg2); background: transparent; border: 0; border-radius: var(--radius-sm); }
  button:hover:enabled, button:focus-visible, button:not(.text)[aria-pressed="true"] { color: var(--accent); background: var(--bg3); }
  button.text { padding-inline: var(--space-1); font: inherit; white-space: nowrap; }
  button:disabled, button[aria-disabled="true"]:not([aria-pressed="true"]) { opacity: var(--disabled-opacity, .45); }
  @media (pointer: coarse) { button { min-width: var(--control-height); min-height: var(--control-height); } }
</style>
