<script lang="ts">
  import Nav from "./Nav.svelte";
  import ChatsScreen from "./screens/Chat/ChatsScreen.svelte";
  import ProjectsScreen from "./screens/Projects/ProjectsScreen.svelte";
  import AgentsScreen from "./screens/Agents/AgentsScreen.svelte";
  import SentinelScreen from "./screens/Sentinel/SentinelScreen.svelte";
  import WorkflowsScreen from "./screens/Workflows/WorkflowsScreen.svelte";
  import HealthScreen from "./screens/Health/HealthScreen.svelte";
  import SettingsScreen from "./screens/Settings/SettingsScreen.svelte";
  import ManagementScreen from "./screens/Management/ManagementScreen.svelte";
  import LogsScreen from "./screens/Logs/LogsScreen.svelte";
  import MemoryScreen from "./screens/Memory/MemoryScreen.svelte";
  import SecretPromptModal from "./SecretPromptModal.svelte";
  import CredentialPromptModal from "./CredentialPromptModal.svelte";
  import TriggerPromptModal from "./TriggerPromptModal.svelte";
  import InputClassificationModal from "./InputClassificationModal.svelte";
  import ConfirmPromptModal from "./ConfirmPromptModal.svelte";
  import { getActiveScreen } from "./lib/stores/nav.svelte.js";
  import { getModalKind } from "./lib/stores/modal.svelte.js";

  const screen = $derived(getActiveScreen());
  const modal = $derived(getModalKind());
</script>

<div class="app-sidebar">
  <Nav />
</div>

<main class="screens">
  <div class="chat-view" hidden={screen !== "chat"}><ChatsScreen active={screen === "chat"} /></div>
  <div class="code-view" hidden={screen !== "code"}>
    <ChatsScreen kind="code" active={screen === "code"} />
  </div>
  {#if screen === "projects"}
    <ProjectsScreen />
  {:else if screen === "agents"}
    <AgentsScreen />
  {:else if screen === "sentinel"}
    <SentinelScreen />
  {:else if screen === "workflows"}
    <WorkflowsScreen />
  {:else if screen === "health"}
    <HealthScreen />
  {:else if screen === "settings"}
    <SettingsScreen />
  {:else if screen === "tools"}
    <ManagementScreen />
  {:else if screen === "logs"}
    <LogsScreen />
  {:else if screen === "memory"}
    <MemoryScreen />
  {/if}
</main>

{#if modal === "secret"}
  <SecretPromptModal />
{:else if modal === "credential"}
  <CredentialPromptModal />
{:else if modal === "trigger"}
  <TriggerPromptModal />
{:else if modal === "confirm"}
  <ConfirmPromptModal />
{/if}

<style>
  .app-sidebar { flex: 0 0 var(--nav-width); min-width: 0; height: 100%; display: flex; flex-direction: column; background: var(--bg2); border-right: 1px solid var(--border); }
  .chat-view, .code-view { height: 100%; }
  .screens {
    min-width: 0;
    flex: 1;
    position: relative;
    overflow: hidden;
  }
</style>

<InputClassificationModal />
