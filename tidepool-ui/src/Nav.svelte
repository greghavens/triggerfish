<script lang="ts">
  import Icon from "./lib/components/Icon.svelte";
  import Badge from "./lib/components/Badge.svelte";
  import StatusDot from "./lib/components/StatusDot.svelte";
  import {
    SCREENS, managementSections, managementView,
    getActiveScreen,
    getBadges,
    getStatusDots,
    navigateTo,
  } from "./lib/stores/nav.svelte.js";
  import { statusToColor } from "./lib/types.js";
  import type { ScreenId, StatusColor } from "./lib/types.js";

  import { getSelectedChat, getChatHistory, openChat, OWNER_CHAT } from "./lib/stores/chats.svelte.js";
  import { SECTIONS, settingsLabels, getActiveSection, requestSection } from "./lib/stores/settings.svelte.js";
  import { getWorkflowView, selectRunHistory, selectSavedWorkflows } from "./lib/stores/workflows.svelte.js";

  const labels: Record<ScreenId, string> = {
    chat: "Chats",
    agents: "Agents",
    sentinel: "Sentinel",
    workflows: "Workflows",
    health: "Health",
    tools: "Tools",
    settings: "Settings",
    logs: "Logs",
    memory: "Memory",
  };

  const iconNames: Record<ScreenId, string> = {
    chat: "chat",
    agents: "agents",
    sentinel: "sentinel",
    workflows: "workflows",
    health: "health",
    tools: "settings",
    settings: "settings",
    logs: "logs",
    memory: "memory",
  };

  const sections = new Set<ScreenId>(["chat", "workflows", "tools", "settings"]);
  function destinations(screen: ScreenId) {
    switch (screen) {
      case "chat":
        return [{ id: OWNER_CHAT, name: "Owner chat" }, ...getChatHistory()].map(({ id, name }) => ({
          label: name, active: getSelectedChat() === id, open: () => openChat(id),
        }));
      case "workflows":
        return [
          { label: "Run history", active: getWorkflowView() === "history", open: selectRunHistory },
          { label: "Saved workflows", active: getWorkflowView() === "saved", open: selectSavedWorkflows },
        ];
      case "settings":
        return SECTIONS.map(id => ({ label: settingsLabels[id], active: getActiveSection() === id, open: () => requestSection(id) }));
      case "tools":
        return managementSections.map(({ id, label }) => ({
          label, active: managementView.selected === id, open: () => { managementView.selected = id; },
        }));
      default: return [];
    }
  }

  let collapsed = $state(false);
  $effect(() => {
    getActiveScreen();
    collapsed = false;
  });

  function select(screen: ScreenId) {
    if (getActiveScreen() === screen && sections.has(screen)) {
      collapsed = !collapsed;
    } else {
      navigateTo(screen);
    }
  }
</script>

<nav class="nav-bar" aria-label="Tidepool">
  <div class="nav-items">
    {#each SCREENS as screen}
      {@const isActive = getActiveScreen() === screen}
      {@const badge = getBadges()[screen]}
      {@const dot = getStatusDots()[screen]}
      {@const hasChildren = sections.has(screen)}
      {@const expanded = hasChildren && isActive && !collapsed}
      <button
        class="nav-item"
        class:active={isActive}
        onclick={() => select(screen)}
        aria-controls={hasChildren ? `nav-children-${screen}` : undefined}
        aria-expanded={hasChildren ? expanded : undefined}
        title={labels[screen]}
        aria-current={isActive ? "page" : undefined}
      >
        <div class="nav-icon">
          <Icon name={iconNames[screen]} size={20} />
          {#if badge > 0}
            <div class="nav-badge-wrap">
              <Badge count={badge} />
            </div>
          {/if}
          {#if dot}
            <div class="nav-dot-wrap">
              <StatusDot color={statusToColor(dot) as StatusColor} size={6} />
            </div>
          {/if}
        </div>
        <span class="nav-label">{labels[screen]}</span>
        {#if hasChildren}
          <span class="caret" class:expanded aria-hidden="true"></span>
        {/if}
      </button>
      {#if hasChildren}
        <div id={`nav-children-${screen}`} class="nav-children" class:chat-history={screen === "chat"} hidden={!expanded}>
          {#if isActive}
            {#if screen === "chat"}<span class="group-label">Chat history</span>{/if}
            {#each destinations(screen) as item}
              <button class="destination" aria-current={item.active ? "page" : undefined}
                title={item.label} onclick={item.open}>{item.label}</button>
            {/each}
          {/if}
        </div>
      {/if}
    {/each}
  </div>
</nav>

<style>
  .nav-bar {
    width: 100%;
    min-height: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    background: var(--bg2);

    z-index: 10;
  }


  .nav-items {
    flex: 1;
    display: flex;
    flex-direction: column;
    padding: 8px 0;
    position: relative;
    overflow-y: auto;
  }

  .nav-item.active::before {
    content: "";
    position: absolute;
    top: 50%;
    left: 0;
    width: 3px;
    height: 28px;
    background: var(--accent);
    border-radius: 0 3px 3px 0;
    transform: translateY(-50%);
  }

  .nav-item {
    position: relative;
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: flex-start;
    padding-inline: 16px;
    width: 100%;
    height: 40px;
    flex-shrink: 0;
    gap: 10px;
    color: var(--fg3);
    transition:
      color var(--transition-fast),
      box-shadow var(--transition-fast);
  }

  .nav-item:hover {
    color: var(--fg);
    box-shadow: inset 0 0 12px var(--accent-dim);
  }

  .nav-item.active {
    color: var(--accent);
  }

  .nav-icon {
    position: relative;
  }

  .caret {
    width: 6px;
    height: 6px;
    margin-left: auto;
    border-right: 1px solid currentColor;
    border-bottom: 1px solid currentColor;
    transform: rotate(-45deg);
  }

  .caret.expanded { transform: rotate(45deg); }

  .nav-children {
    padding-inline: 22px 6px;
    margin-bottom: 4px;
  }

  .group-label { display: block; padding: 4px 10px; color: var(--fg2); font-size: 12px; }
  .destination {
    display: block; width: 100%; padding: 7px 10px; overflow: hidden;
    white-space: nowrap; text-overflow: ellipsis; text-align: left;
    border-radius: var(--radius-sm); color: var(--fg2);
  }
  .destination:hover, .destination[aria-current="page"] { color: var(--fg); background: var(--bg3); }

  .nav-label {
    font-size: 12px;
    font-weight: 500;
  }

  .nav-badge-wrap {
    position: absolute;
    top: -6px;
    right: -8px;
  }

  .nav-dot-wrap {
    position: absolute;
    bottom: -2px;
    right: -2px;
  }
</style>
