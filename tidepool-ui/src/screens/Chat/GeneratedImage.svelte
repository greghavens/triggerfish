<script lang="ts">
  import { getConnectionState, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";
  import { isGeneratedImage } from "../../../../src/core/image/generated_image.ts";

  let { chatId, messageId, sequence }: {chatId: string; messageId: string; sequence?: number} = $props();
  let src = $state<string>();
  $effect(() => {
    const id = chatId;
    const message = messageId;
    src = undefined;
    if (getConnectionState() !== "connected") return;
    const requestId = crypto.randomUUID();
    function receive(reply: Record<string, unknown>) {
      if (reply.requestId !== requestId || reply.type !== "attachment_preview") return;
      offTopic("chats", receive);
      if (isGeneratedImage(reply.source)) src = "data:" + reply.source.media_type + ";base64," + reply.source.data;
    }
    onTopic("chats", receive);
    send({topic:"chats", action:"attachment_preview", chatId:id, messageId:message, index:0, sequence, requestId});
    return () => offTopic("chats", receive);
  });
</script>

{#if src}<img id={"generated-image-" + messageId} tabindex="-1" {src} alt="Generated illustration" />{/if}

<style>
  img { display: block; max-inline-size: 100%; block-size: auto; }
</style>
