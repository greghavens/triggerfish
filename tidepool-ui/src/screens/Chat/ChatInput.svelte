<script lang="ts">
  import { CHAT_IMAGE_MEDIA_TYPES, MAX_IMAGE_BYTES, type ImageContentBlock } from "../../../../src/core/image/content.ts";
  import { isNativeApp } from "../../lib/tauri.js";
  import Icon from "../../lib/components/Icon.svelte";
  import { sendMessage, cancelGeneration, getThinking, getSentinelMode, getPendingImages, removePendingImage, addPendingImage } from "../../lib/stores/chat.svelte.js";
  import { getTaint } from "../../lib/stores/session.svelte.js";
  import BrowserAnnotation from "./BrowserAnnotation.svelte";
  import { getOwnerQuestion, replyToOwnerQuestion } from "../../lib/stores/chat.svelte.js";
  import { classificationColor } from "../../lib/types.js";

  let inputText = $state("");
  let textareaEl: HTMLTextAreaElement;
  let pasteError = $state("");
  let readingImages = $state(false);
  let awaitingNativePaste = 0;
  $effect(() => {
    if (!isNativeApp()) return;
    window.addEventListener("tidepool-native-image-paste", nativeImagePasted);
    return () => window.removeEventListener("tidepool-native-image-paste", nativeImagePasted);
  });

  const taintColor = $derived(classificationColor(getTaint()));
  const sideCommand = $derived(/^\/btw(?:\s|$)/.test(inputText.trim()));

  function handleSend(): void {
    if (readingImages) return;
    if (getThinking() && !sideCommand) {
      cancelGeneration();
      return;
    }
    if (!inputText.trim() && getPendingImages().length === 0) return;
    sendMessage(inputText);
    inputText = "";
    if (textareaEl) textareaEl.style.height = "auto";
  }

  function handleKeydown(e: KeyboardEvent): void {
    const pasteShortcut =
      (e.ctrlKey && !e.shiftKey && (e.code === "KeyV" || e.key.toLowerCase() === "v")) ||
      (e.shiftKey && !e.ctrlKey && e.key === "Insert");
    if (e.isTrusted && isNativeApp() && !getSentinelMode() && !e.altKey && !e.metaKey && pasteShortcut) {
      awaitingNativePaste = Date.now() + 1500;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  function handleInput(): void {
    if (textareaEl) {
      textareaEl.style.height = "auto";
      textareaEl.style.height = Math.min(textareaEl.scrollHeight, 120) + "px";
    }
  }

  function pendingBytes(): number {
    return getPendingImages().reduce((total, { source }) =>
      total + source.data.length * .75 -
        (source.data.endsWith("==") ? 2 : source.data.endsWith("=") ? 1 : 0), 0);
  }

  function readImage(file: File): Promise<ImageContentBlock> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => {
        const data = String(reader.result).split(",", 2)[1];
        if (!data) return reject(new Error("Clipboard image was empty."));
        resolve({ type: "image", source: { type: "base64", media_type: file.type, data } });
      };
      reader.readAsDataURL(file);
    });
  }

  async function handlePaste(e: ClipboardEvent): Promise<void> {
    awaitingNativePaste = 0;
    const clipboard = e.clipboardData;
    if (!clipboard || getSentinelMode()) return;
    const files = [...(clipboard.files ?? [])].filter((file) => file.type.startsWith("image/"));
    if (!files.length) {
      if (e.isTrusted && isNativeApp() && !clipboard.getData("text/plain")) {
        awaitingNativePaste = Date.now() + 1500;
      }
      return;
    }
    e.preventDefault();
    if (readingImages) return;
    if (files.some((file) => !CHAT_IMAGE_MEDIA_TYPES.some((type) => type === file.type))) {
      pasteError = "Use a PNG, JPEG, WebP, or GIF image.";
      return;
    }
    if (pendingBytes() + files.reduce((total, file) => total + file.size, 0) > MAX_IMAGE_BYTES) {
      pasteError = "Images can total up to 10 MB per message.";
      return;
    }
    pasteError = "";
    readingImages = true;
    try {
      const images = await Promise.all(files.map(readImage));
      if (!getSentinelMode()) for (const image of images) addPendingImage(image);
    } catch {
      pasteError = "Could not read the image from the clipboard.";
    } finally {
      readingImages = false;
    }
  }

  function nativeImagePasted(event: Event): void {
    if (awaitingNativePaste < Date.now() || document.activeElement !== textareaEl || getSentinelMode()) return;
    awaitingNativePaste = 0;
    const data = (event as CustomEvent<unknown>).detail;
    if (typeof data !== "string" || pendingBytes() + data.length * .75 > MAX_IMAGE_BYTES) {
      pasteError = "The clipboard image could not be read or exceeds 10 MB.";
      return;
    }
    pasteError = "";
    addPendingImage({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  }

</script>

<div class="input-area">
  {#if getOwnerQuestion()}
    {#key getOwnerQuestion()?.nonce}
      {@const annotation = getOwnerQuestion()?.annotation}
      {#if annotation}
        <BrowserAnnotation image={annotation} reply={replyToOwnerQuestion} />
        {#if getOwnerQuestion()?.error}<p role="alert">{getOwnerQuestion()?.error}</p>{/if}
      {:else}
      <form onsubmit={(event) => {
        event.preventDefault();
        const answer = new FormData(event.currentTarget).get("answer");
        if (typeof answer === "string" && answer.trim()) replyToOwnerQuestion(answer.trim());
      }}>
        <label style="white-space: pre-wrap">Agent question{"\n"}{getOwnerQuestion()?.message}
          <input name="answer" aria-label="Answer to the agent" maxlength="1000" required />
        </label>
        {#if getOwnerQuestion()?.error}<p role="alert">{getOwnerQuestion()?.error}</p>{/if}
        <button type="submit">Send answer</button>
        <button type="button" onclick={() => replyToOwnerQuestion(null)}>Skip</button>
      </form>
      {/if}
    {/key}
  {/if}
  {#if getPendingImages().length > 0}
    <div class="paste-indicator">
      {#each getPendingImages() as _, i}
        <span class="paste-chip">
          <Icon name="image" size={12} />
          Image {i + 1}
          <button class="paste-remove" onclick={() => removePendingImage(i)}>&times;</button>
        </span>
      {/each}
    </div>
  {/if}

  {#if pasteError}<p class="mode-status" role="alert">{pasteError}</p>{/if}
  {#if getSentinelMode()}
    <div class="mode-status" role="status">Sentinel mode · /sentinel to exit</div>
  {/if}

  <div class="input-bar" style:box-shadow="0 -2px 0 0 {taintColor} inset">
    <textarea
      bind:this={textareaEl}
      bind:value={inputText}
      onkeydown={handleKeydown}
      oninput={handleInput}
      onpaste={handlePaste}
      placeholder={getSentinelMode() ? "Ask Sentinel…" : "Send a message..."}
      rows="1"
      disabled={false}
    ></textarea>
    <button
      class="send-btn"
      class:stop={getThinking() && !sideCommand}
      onclick={handleSend}
      title={getThinking() && !sideCommand ? "Stop" : "Send"}
    >
      <Icon name={getThinking() && !sideCommand ? "stop" : "send"} size={18} />
    </button>
  </div>
</div>

<style>
  .input-area {
    padding: 12px 16px;
  }

  .mode-status {
    margin-bottom: 6px;
    font-size: 12px;
    color: var(--fg2);
  }

  .paste-indicator {
    display: flex;
    gap: 6px;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }

  .paste-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    background: var(--bg3);
    border-radius: 12px;
    font-size: 11px;
    color: var(--fg2);
  }

  .paste-remove {
    font-size: 14px;
    color: var(--fg3);
    padding: 0 2px;
    line-height: 1;
  }

  .paste-remove:hover {
    color: var(--status-red);
  }

  .input-bar {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    background: var(--bg3);
    border: 1px solid var(--border);
    border-radius: 24px;
    padding: 8px 8px 8px 16px;
    transition: box-shadow var(--transition-normal);
  }

  .input-bar:focus-within {
    border-color: var(--accent);
  }

  textarea {
    flex: 1;
    border: none;
    background: none;
    resize: none;
    padding: 4px 0;
    font-size: 14px;
    line-height: 1.4;
    color: var(--fg);
    max-height: 120px;
    outline: none;
  }

  .send-btn {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--accent);
    color: var(--bg);
    flex-shrink: 0;
    transition:
      background var(--transition-fast),
      transform var(--transition-fast);
  }

  .send-btn:hover {
    transform: scale(1.05);
  }

  .send-btn.stop {
    background: var(--status-red);
  }
</style>
