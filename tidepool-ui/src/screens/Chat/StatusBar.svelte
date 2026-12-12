<script lang="ts">
  import StatusDot from "../../lib/components/StatusDot.svelte";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import { tick } from "svelte";
  import { getConnectionState } from "../../lib/stores/websocket.svelte.js";
  import { getTaint, getProvider, getModel, getMcpConnected, getMcpConfigured, getModelAvailability, watchModelAvailability } from "../../lib/stores/session.svelte.js";
  import { getTorIndicator } from "../../lib/stores/tor.svelte.js";
  import type { ClassificationLevel, StatusColor } from "../../lib/types.js";
  import type { ChatAction } from "../../lib/chat_actions.js";
  import { getChatAction, getThinking, sendMessage, showChatAction } from "../../lib/stores/chat.svelte.js";
  import { navigateTo } from "../../lib/stores/nav.svelte.js";
  import ModelAdmin from "../Management/ModelAdmin.svelte";
  import ConnectionWizard from "./ConnectionWizard.svelte";
  import ChatCommandForm from "./ChatCommandForm.svelte";
  import { openChat, OWNER_CHAT, getThread, selectThreadModel } from "../../lib/stores/chats.svelte.js";
  import { submitChatInput } from "../../lib/chat_submit.js";
  import Icon from "../../lib/components/Icon.svelte";
  type CodeStatus = {
    provider: string;
    model: string;
    taint?: ClassificationLevel;
    models?: readonly string[];
    onSelect: (reference: string, newlyConnected?: boolean) => void;
    disabled: boolean;
  };
  let { chatId, code, pickerOnly = false, active = true }: {
    chatId?: string; code?: CodeStatus; pickerOnly?: boolean; active?: boolean;
  } = $props();
  // Code sessions keep their own picker state so they never open, close, or
  // command the owner Chat picker.
  let codeAction = $state<ChatAction | undefined>();
  function setAction(next?: ChatAction) {
    if (code) codeAction = next;
    else showChatAction(next);
  }
  const thread = $derived(!code && chatId ? getThread(chatId) : undefined);
  const action = $derived(code ? codeAction : getChatAction());
  const gatewayState = $derived(getConnectionState());
  const ready = $derived(gatewayState === "connected");
  const provider = $derived(code ? code.provider ?? "" : chatId ? thread?.provider ?? "" : getProvider());
  const model = $derived(code ? code.model : chatId ? thread?.model ?? "" : getModel());
  const hasModelPicker = $derived(!!provider || !!code?.models?.length);
  const taint = $derived(code ? code.taint : chatId ? thread?.taint ?? "PUBLIC" : getTaint());
  const providerNames: Record<string, string> = {
    triggerfish: "Triggerfish",
    openrouter: "OpenRouter",
    lmstudio: "LM Studio",
  };
  const providerName = $derived(Object.hasOwn(providerNames, provider) ? providerNames[provider] : provider);
  const modelStatuses: Record<string, { label: string; color: StatusColor }> = {
    checking: { label: "Checking connection…", color: "gray" },
    authenticated: { label: "Connected", color: "green" },
    ready: { label: "Model ready", color: "green" },
    reachable: { label: "Model listed by endpoint", color: "green" },
    unauthorized: { label: "Authorization failed", color: "red" },
    offline: { label: "Model endpoint offline", color: "red" },
    missing: { label: "Model missing from endpoint", color: "red" },
    failed: { label: "Model request failed", color: "red" },
    unknown: { label: "Model availability unverified", color: "gray" },
    unavailable: { label: "Status unavailable", color: "gray" },
  };
  const modelStatus = $derived(modelStatuses[
    !ready ? "unavailable" : code && !model ? "unknown" : getModelAvailability(provider, model)
  ]);
  $effect(() => {
    if (active && ready && provider && (!code || model)) return watchModelAvailability(provider, model);
  });

  let picker = $state<HTMLDivElement>();
  let opener = $state<HTMLButtonElement>();
  $effect(() => {
    if (!action) return;
    const choosingModel = action.view === "models";
    const previous = document.activeElement;
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape" && picker?.getClientRects().length && !document.querySelector('[aria-modal="true"], :popover-open')) {
        setAction();
        if (choosingModel) opener?.focus();
        else if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
      }
    }
    function dismissOutside(event: PointerEvent) {
      const target = event.target;
      if (picker?.getClientRects().length && target instanceof Node &&
        !picker.contains(target) && !opener?.contains(target)) setAction();
    }
    if (choosingModel) {
      document.addEventListener("pointerdown", dismissOutside);
      void tick().then(() => {
        if (action?.view === "models" && picker?.getClientRects().length) {
          picker.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
        }
      });
    }
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("keydown", dismiss);
      if (choosingModel) document.removeEventListener("pointerdown", dismissOutside);
    };
  });

  /** Opens the model panel (or provider connection when none is set) and focuses its opener. */
  export function openModels() {
    if (!ready || (hasModelPicker && code?.disabled)) return;
    setAction({ view: hasModelPicker ? "models" : "connect" });
    if (!hasModelPicker) void tick().then(() => opener?.focus());
  }

  function codeAllows(reference: string) {
    return !!code && (code.models === undefined || code.models.includes(reference));
  }

  function useModel(reference: string, needsSignIn?: boolean, newlyConnected = false) {
    if (needsSignIn) { setAction(); navigateTo("tools"); return; }
    if (code) {
      if (code.disabled || !ready || (!newlyConnected && !codeAllows(reference))) return;
      codeAction = undefined;
      code.onSelect(reference, newlyConnected);
      return;
    }
    if (chatId ? thread?.running || thread?.pending : getThinking()) return;
    showChatAction();
    if (chatId) selectThreadModel(chatId, reference);
    else sendMessage("/model " + reference);
  }

  function selectListedModel(reference: string) {
    useModel(reference);
    opener?.focus();
  }
  const activeReference = $derived(provider
    ? model && !(provider === "triggerfish" && model === "auto") ? provider + "/" + model : provider
    : undefined);
  const chooseDisabled = $derived(!ready || (code ? code.disabled : chatId ? !!(thread?.running || thread?.pending) : getThinking()));

  const mcpColor: StatusColor = $derived(
    getMcpConfigured() === 0
      ? "gray"
      : getMcpConnected() === getMcpConfigured()
        ? "green"
        : getMcpConnected() > 0
          ? "yellow"
          : "red",
  );
  const torIndicator = $derived(getTorIndicator());
</script>


{#snippet modelControl()}
  {#if hasModelPicker}
    <div class="provider-control" aria-live="polite" aria-atomic="true">
      <button type="button" class="provider" aria-expanded={action?.view === "models"} bind:this={opener}
        title={provider ? `Choose a model (${provider}${model ? "/" + model : ""})` : "Choose a model"}
        onclick={() => setAction(action?.view === "models" ? undefined : { view: "models" })}
        disabled={!ready || code?.disabled}>
        {#if provider}
          <StatusDot color={modelStatus.color} size={7} />
          <span class="provider-route">
            <span class="provider-name">{providerName}</span>
            {#if model}<span class="provider-model">{model}</span>{/if}
          </span>
          <span class="model-status">{modelStatus.label}</span>
        {:else}
          <span class="provider-name">Choose a model</span>
        {/if}
        <span class="provider-chevron" aria-hidden="true"></span>
      </button>
    </div>
  {:else if ready}
    <button type="button" class="provider" bind:this={opener}
      onclick={() => setAction({ view: "connect" })}>Connect a provider</button>
  {/if}
{/snippet}

{#if pickerOnly}
  {@render modelControl()}
{:else}
<div class="status-bar">
  <div class="status-left">
    <span class="gateway-status" aria-live="polite">
      <StatusDot color={gatewayState === "connected" ? "green" : gatewayState === "connecting" ? "yellow" : "red"} size={7} />
      {gatewayState === "connected"
        ? "Gateway connected"
        : gatewayState === "connecting"
          ? "Gateway connecting…"
          : "Gateway disconnected"}
    </span>
    {#if torIndicator}
      <span class="tor-status" title={torIndicator.title}>
        <StatusDot color={torIndicator.color} size={7} />
        <span aria-live="polite">{torIndicator.label}</span>
        {#if torIndicator.percent !== undefined}
          <span class="tor-percent">{torIndicator.percent}%</span>
        {/if}
      </span>
    {/if}
    {@render modelControl()}
  </div>
  <div class="status-right">
    {#if thread?.jailed}
      <span class="jail-status" title="Jailed chat: created content stays in memory; only Save As writes to disk.">
        <Icon name="lock" size={12} />
        Jail
      </span>
    {/if}
    {#if getMcpConfigured() > 0}
      <span class="mcp-status">
        <StatusDot color={mcpColor} size={6} />
        MCP {getMcpConnected()}/{getMcpConfigured()}
      </span>
    {/if}
    {#if taint}<TaintBadge level={taint} />{/if}
  </div>
</div>
{/if}
{#if action}
  <div bind:this={picker} class="model-picker surface-panel" class:picker-only={pickerOnly}
    class:connection-picker={action.view === "connect"}>
    {#if action.view === "connect"}
      {#key action.value}
        <ConnectionWizard initialProvider={action.value} close={() => setAction()} {useModel} allowed={code?.models} />
      {/key}
    {:else if action.view === "models"}
      <ModelAdmin choose={selectListedModel} allowed={code?.models} {activeReference} {chooseDisabled} />
      <div class="model-connect">
        <button type="button" onclick={() => setAction({ view: "connect" })}>Connect a provider</button>
      </div>
    {:else if !code && action.view === "agents"}
      <div class="management-actions">
        <button type="button" onclick={() => setAction({ view: "connect" })}>Connect a provider</button>
        <button type="button" onclick={() => setAction()}>Close</button>
      </div>
      <ModelAdmin agentsOnly chooseAgent={chatId ? undefined : (profile) => {
        if (getThinking()) return;
        showChatAction();
        sendMessage("/agent-profile " + profile);
      }} />
    {:else if code}
      <!-- Code only exposes model and connection views. -->
    {:else if action.view === "owner"}
      <p><code>{action.value?.split(" ")[0]}</code> uses the owner chat.</p>
      <div class="management-actions">
        <button type="button" onclick={() => {
          const command = action?.value;
          if (!command) return;
          openChat(OWNER_CHAT);
          submitChatInput(command);
        }}>Continue in Owner chat</button>
        <button type="button" onclick={() => showChatAction()}>Close</button>
      </div>
    {:else if action.view === "help"}
      {#if action.unknown}<p role="status">Unknown command <code>{action.unknown}</code>. Choose a command below.</p>{/if}
      <div class="management-actions" aria-label="Chat commands">
        {#each [
          ["/connect", "Connect a provider"], ["/model", "Choose a model"], ["/agent-profile", "Choose an agent"],
          ["/sentinel", "Toggle Sentinel chat"], ["/status", "View status"], ["/tor", "Tor egress"],
          ["/btw", "Side question"], ["/goal", "Goal status"], ["/cron", "Schedule a workflow"],
          ["/approvals", "Approval inbox"], ["/skill", "Skill tools"], ["/conversation", "Open a conversation"],
          ["/recover", "Recover an execution"], ["/recover-team", "Recover a team"], ["/recover-subagent", "Recover a subagent"],
          ["/compact", "Compact context"], ["/bumpers", "Toggle bumpers"], ["/jail", "Toggle memory jail"], ["/clear", "Clear context"],
        ] as [command, label]}
          <button type="button" onclick={() => { showChatAction(); submitChatInput(command, chatId); }}>
            <code>{command}</code> {label}
          </button>
        {/each}
        <button type="button" onclick={() => showChatAction()}>Close</button>
      </div>
    {:else}
      {#key action.value ?? action.view}<ChatCommandForm {action} />{/key}
    {/if}
  </div>
{/if}

<style>
  .status-bar {
    flex-wrap: wrap;
    background: var(--bg2);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-4);
    border-bottom: 1px solid var(--border);
    font-size: var(--text-meta);
    border-radius: 0;
  }

  .status-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    min-width: 0;
    gap: var(--space-1) var(--space-4);
  }

  .gateway-status {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--fg2);
    white-space: nowrap;
  }

  .tor-status {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--fg2);
    white-space: nowrap;
  }

  .tor-percent {
    font-variant-numeric: tabular-nums;
    color: var(--fg2);
  }

  .provider-control { min-width: 0; max-width: 100%; }
  .provider {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    max-width: 100%;
    color: var(--fg);
    background: var(--bg2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: var(--space-1) 9px;
    text-align: left;
  }
  .provider:not(:disabled):hover, .provider[aria-expanded="true"] { border-color: var(--accent); }
  .provider:disabled { cursor: default; }
  .provider-route { display: flex; flex-wrap: wrap; align-items: baseline; min-width: 0; column-gap: var(--space-1); }
  .provider-name, .provider-model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .provider-name { font-weight: 600; }
  .provider-model { color: var(--fg2); font-family: var(--font-mono); font-size: var(--text-meta); }
  .model-status { color: var(--fg2); border-inline-start: 1px solid var(--border); padding-inline-start: var(--space-2); }
  .provider-chevron {
    width: 6px;
    height: 6px;
    flex: none;
    border: solid var(--fg2);
    border-width: 0 1px 1px 0;
    transform: translateY(-2px) rotate(45deg);
  }

  .model-picker {
    align-self: flex-start;
    width: min(50rem, calc(100% - 2rem));
    margin: .75rem 1rem 0;
    padding: 1rem;
    max-height: 60vh;
    overflow: auto;
  }
  .picker-only {
    position: absolute;
    inset-block-start: 100%;
    inset-inline: 0;
    z-index: 1;
    width: 100%;
    margin: var(--space-2) 0 0;
    background: var(--bg2);
  }
  .connection-picker { max-width: 37rem; background: var(--bg2); }
  .model-connect { margin-block-start: var(--space-2); }
  .model-picker :global(.management-actions) { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; }
  .model-picker :global(article) { border-bottom: 1px solid var(--border); padding: .4rem 0; }
  .model-picker :global(button:disabled) { opacity: .55; cursor: default; }

  .status-right {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .mcp-status {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    color: var(--fg2);
    font-size: var(--text-meta);
  }

  .jail-status {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    color: var(--fg2);
    font-size: var(--text-meta);
    white-space: nowrap;
  }
</style>
