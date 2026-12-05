<script lang="ts">
  import ChatIconButton from "../../lib/components/ChatIconButton.svelte";
  import { isConnected, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";

  type ResponseVote = "up" | "down";

  let { chatId, messageId, feedbackId }: {
    chatId: string; messageId: string; feedbackId: string;
  } = $props();

  const storageKey = $derived("triggerfish.response-feedback." + feedbackId);
  let vote = $state<ResponseVote>();
  let pending = $state(false);
  let status = $state("");
  let failed = $state(false);

  $effect(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      vote = saved === "up" || saved === "down" ? saved : undefined;
    } catch {
      vote = undefined;
    }
  });

  let cleanup: (() => void) | undefined;
  let resetStatus: ReturnType<typeof setTimeout>;
  $effect(() => () => {
    cleanup?.();
    clearTimeout(resetStatus);
  });

  function submit(next: ResponseVote) {
    if (pending || !isConnected() || vote === next) return;
    const requestId = crypto.randomUUID();
    pending = true;
    clearTimeout(resetStatus);
    status = "";
    failed = false;
    const timeout = setTimeout(() => finish(false), 10000);
    function dispose() {
      clearTimeout(timeout);
      offTopic("chats", receive);
      offTopic("shell", disconnect);
    }
    cleanup = dispose;
    function finish(saved: boolean) {
      dispose();
      cleanup = undefined;
      pending = false;
      if (!saved) {
        failed = true;
        status = "Could not save feedback. Try again.";
        resetStatus = setTimeout(() => { status = ""; failed = false; }, 4000);
        return;
      }
      vote = next;
      status = "Feedback saved";
      try { localStorage.setItem(storageKey, next); } catch { /* The gateway already saved the vote. */ }
    }
    function receive(event: Record<string, unknown>) {
      if (event.requestId === requestId) {
        finish(event.type === "response_feedback_saved" && event.feedbackId === feedbackId);
      }
    }
    function disconnect(event: Record<string, unknown>) {
      if (event.type === "ws_disconnected") finish(false);
    }
    onTopic("chats", receive);
    onTopic("shell", disconnect);
    send({ topic: "chats", action: "response_feedback", chatId, messageId, requestId, vote: next });
  }
</script>

<ChatIconButton icon="thumb-up" label="Rate response thumbs up" onclick={() => submit("up")}
  disabled={!isConnected()} ariaDisabled={pending || vote === "up"} pressed={vote === "up"} />
<ChatIconButton icon="thumb-down" label="Rate response thumbs down" onclick={() => submit("down")}
  disabled={!isConnected()} ariaDisabled={pending || vote === "down"} pressed={vote === "down"} />
<span role="status" class:sr-only={!failed}>{status}</span>
