<script lang="ts">
  import ChatIconButton from "../../lib/components/ChatIconButton.svelte";
  import { isConnected, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";

  type ResponseVote = "up" | "down";

  let { chatId, messageId, feedbackId, sequence }: {
    chatId: string; messageId: string; feedbackId: string; sequence?: number;
  } = $props();

  let vote = $state<ResponseVote>();
  let pending = $state(false);
  let unavailable = $state(false);
  let status = $state("");
  let failed = $state(false);
  let requestId: string | undefined;
  let timeout: ReturnType<typeof setTimeout>;

  function request(action: "response_feedback" | "response_feedback_status", next?: ResponseVote) {
    clearTimeout(timeout);
    requestId = crypto.randomUUID();
    pending = true;
    failed = false;
    status = "";
    send({ topic: "chats", action, chatId, messageId, sequence, requestId, ...(next && { vote: next }) });
    timeout = setTimeout(() => {
      pending = false;
      requestId = undefined;
      if (next && isConnected()) return request("response_feedback_status");
      failed = true;
      status = "Could not confirm feedback. Try again.";
    }, 10000);
  }

  $effect(() => {
    const chat = chatId, message = messageId, feedback = feedbackId;
    vote = undefined;
    unavailable = false;
    pending = false;
    status = "";
    if (!isConnected()) return;
    function receive(event: Record<string, unknown>) {
      const own = !!requestId && event.requestId === requestId;
      const broadcast = event.type === "response_feedback_saved" && event.chatId === chat &&
        event.messageId === message && event.feedbackId === feedback;
      if (!own && !broadcast) return;
      if (own) { clearTimeout(timeout); pending = false; requestId = undefined; }
      if (event.type === "response_feedback_error") {
        unavailable = event.permanent === true;
        failed = true;
        status = unavailable ? "Feedback is unavailable for this response." : "Could not save feedback. Try again.";
      } else if (event.feedbackId === feedback) {
        vote = event.vote === "up" || event.vote === "down" ? event.vote : undefined;
        failed = false;
        status = vote ? "Feedback saved" : "";
      }
    }
    onTopic("chats", receive);
    request("response_feedback_status");
    return () => { offTopic("chats", receive); clearTimeout(timeout); requestId = undefined; };
  });

  function submit(next: ResponseVote) {
    if (!pending && !unavailable && isConnected() && vote !== next) request("response_feedback", next);
  }
</script>

<ChatIconButton icon="thumb-up" label="Rate response thumbs up" onclick={() => submit("up")}
  disabled={unavailable || !isConnected()} ariaDisabled={pending || vote === "up"} pressed={vote === "up"} />
<ChatIconButton icon="thumb-down" label="Rate response thumbs down" onclick={() => submit("down")}
  disabled={unavailable || !isConnected()} ariaDisabled={pending || vote === "down"} pressed={vote === "down"} />
<span role="status" class:sr-only={!failed}>{status}</span>
