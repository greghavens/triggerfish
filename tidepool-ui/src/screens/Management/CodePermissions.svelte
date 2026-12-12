<script lang="ts">
  import { onMount, untrack } from "svelte";
  import ApprovalRequest from "../../lib/components/ApprovalRequest.svelte";
  import { listCodePermissions, replyCodePermission, type CodePermission, type CodeSessionIdentity } from "../../lib/stores/code_sessions.svelte.js";

  let { scope, current, restoreFocus, running }: {
    scope: CodeSessionIdentity;
    running: boolean;
    current: (scope: CodeSessionIdentity) => boolean;
    restoreFocus: () => void;
  } = $props();

  let requests = $state<CodePermission[]>([]);
  let replying = $state(false);
  let panel = $state<HTMLElement>();
  const lifetime = new AbortController();
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let listing: AbortController | undefined;

  function isCurrent() {
    return !lifetime.signal.aborted && current(scope);
  }

  function replace(items: CodePermission[]) {
    const focused = document.activeElement;
    const permission = focused?.closest("[data-permission]")?.getAttribute("data-permission");
    if (panel?.contains(focused) && !items.some(({ id }) => id === permission)) restoreFocus();
    requests = items;
  }

  async function poll() {
    if (!isCurrent() || replying || listing) return;
    const controller = new AbortController();
    listing = controller;
    try {
      const items = await listCodePermissions(scope, controller.signal);
      if (isCurrent() && !controller.signal.aborted) replace(items);
    } catch {
      if (isCurrent() && !controller.signal.aborted) replace([]);
    } finally {
      if (listing === controller) {
        listing = undefined;
        if (isCurrent() && !replying && running && !document.hidden) refresh = setTimeout(poll, 5000);
      }
    }
  }

  async function decide(id: string, decision: "once" | "reject") {
    if (!isCurrent() || replying || !requests.some((entry) => entry.id === id)) return;
    clearTimeout(refresh);
    listing?.abort();
    listing = undefined;
    const focused = panel?.contains(document.activeElement);
    replying = true;
    try {
      await replyCodePermission(scope, id, decision, lifetime.signal);
    } catch {
      // The request may have expired or lost authority. Reload before any retry.
    } finally {
      if (isCurrent()) {
        if (focused && document.activeElement === document.body) restoreFocus();
        replace(requests.filter((entry) => entry.id !== id));
        replying = false;
        void poll();
      }
    }
  }

  function refreshVisible() {
    clearTimeout(refresh);
    if (!document.hidden) void poll();
  }

  $effect(() => {
    running;
    untrack(refreshVisible);
  });

  onMount(() => {
    document.addEventListener("visibilitychange", refreshVisible);
    window.addEventListener("focus", refreshVisible);
    return () => {
      document.removeEventListener("visibilitychange", refreshVisible);
      window.removeEventListener("focus", refreshVisible);
      lifetime.abort();
      clearTimeout(refresh);
      listing?.abort();
    };
  });
</script>

{#if requests.length}
  <section bind:this={panel} class="management-panel" aria-label="Permissions">
    {#each requests as item (item.id)}
      <div data-permission={item.id}>
        <ApprovalRequest tool={item.tool} description={item.resource} disabled={replying}
          approveLabel="Once" rejectLabel="Reject" decide={approved => void decide(item.id, approved ? "once" : "reject")} />
      </div>
    {/each}
  </section>
{/if}
