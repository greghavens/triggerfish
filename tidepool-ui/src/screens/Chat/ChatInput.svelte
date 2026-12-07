<script lang="ts">
  import {
    attachmentBytes,
    chatAttachments,
    MAX_CHAT_ATTACHMENTS,
    type ChatAttachment,
    validAttachmentName,
    MAX_IMAGE_BYTES,
    type ImageContentBlock,
  } from "../../../../src/core/image/content.ts";
  import { chatFileSource, droppedNativeFile, readChatFile, withThumbnail } from "../../lib/chat_attachments.js";
  import AttachmentRow from "../../lib/components/AttachmentRow.svelte";
  import Icon from "../../lib/components/Icon.svelte";
  import { cancelGeneration, getThinking, getSentinelMode, getPendingAttachments, setPendingAttachments } from "../../lib/stores/chat.svelte.js";
  import BrowserAnnotation from "./BrowserAnnotation.svelte";
  import { getOwnerQuestion, replyToOwnerQuestion } from "../../lib/stores/chat.svelte.js";
  import { chatCommandName, submitChatInput } from "../../lib/chat_submit.js";
  import { approveDraftInput } from "../../lib/clipboard_intake.js";
  import { pastedDrafts, getDraft, getDraftAttachments, setDraft, setDraftAttachments, getThread, OWNER_CHAT, stopThread } from "../../lib/stores/chats.svelte.js";
  import { isConnected } from "../../lib/stores/websocket.svelte.js";
  import { pickChatFiles, isNativeApp } from "../../lib/tauri.js";

  let { chatId }: { chatId?: string } = $props();
  let inputText = $state("");
  let textareaEl: HTMLTextAreaElement;
  let filePicker: HTMLInputElement;
  let dropping = $state(false);
  const nativeDrops = new Set<number>();
  let attachmentError = $state("");
  let readingFiles = $state(0);
  let awaitingNativePaste: { chatId?: string; expires: number } | undefined;

  const draftId = $derived(chatId ?? OWNER_CHAT);
  $effect(() => { inputText = getDraft(draftId); });
  $effect(() => {
    if (!isNativeApp()) return;
    window.addEventListener("tidepool-native-file-paste", nativeFilePasted);
    window.addEventListener("tidepool-native-image-paste", nativeImagePasted);
    window.addEventListener("tidepool-native-file-drop", nativeFileDropped);
    return () => {
      window.removeEventListener("tidepool-native-file-paste", nativeFilePasted);
      window.removeEventListener("tidepool-native-image-paste", nativeImagePasted);
      window.removeEventListener("tidepool-native-file-drop", nativeFileDropped);
    };
  });

  const thread = $derived(chatId ? getThread(chatId) : undefined);
  const thinking = $derived(chatId ? !!(thread?.running || thread?.pending) : getThinking());
  const sentinel = $derived(chatId ? thread?.sentinel : getSentinelMode());
  const attachments = $derived(chatId ? getDraftAttachments(chatId) : getPendingAttachments());
  const ownerQuestion = $derived(chatId ? null : getOwnerQuestion());
  const sideCommand = $derived(!!chatCommandName(inputText));

  const hasDraft = $derived(Boolean(inputText.trim()) || attachments.length > 0);

  function handleStop(): void {
    if (chatId) stopThread(chatId);
    else cancelGeneration();
  }

  function handleSend(): void {
    if (!isConnected() || readingFiles) return;
    if (!hasDraft) return;
    const id = draftId;
    if (!submitChatInput(inputText, chatId, pastedDrafts.has(id), pastedDrafts.get(id))) return;
    pastedDrafts.delete(id);
    inputText = "";
    setDraft(id, "");
    if (textareaEl) textareaEl.style.height = "auto";
  }

  function handleKeydown(e: KeyboardEvent): void {
    const pasteShortcut =
      (e.ctrlKey && !e.shiftKey && (e.code === "KeyV" || e.key.toLowerCase() === "v")) ||
      (e.shiftKey && !e.ctrlKey && e.key === "Insert");
    if (e.isTrusted && isNativeApp() && !e.altKey && !e.metaKey && pasteShortcut) {
      awaitingNativePaste = { chatId, expires: Date.now() + 1500 };
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      handleSend();
    }
  }

  function handleInput(): void {
    if (!textareaEl?.value) pastedDrafts.delete(draftId);
    if (textareaEl) setDraft(draftId, textareaEl.value);
    if (textareaEl) {
      textareaEl.style.height = "auto";
      textareaEl.style.height = Math.min(textareaEl.scrollHeight, 120) + "px";
    }
  }

  function pending(id?: string): readonly ChatAttachment[] {
    return id ? getDraftAttachments(id) : getPendingAttachments();
  }

  function setPending(id: string | undefined, files: readonly ChatAttachment[]): void {
    if (id) setDraftAttachments(id, files);
    else setPendingAttachments(files);
  }

  function discardAttachment(index: number): void {
    setPending(chatId, attachments.filter((_, i) => i !== index));
    attachmentError = "";
  }

  function fits(id: string | undefined, count: number, bytes: number): boolean {
    const existing = pending(id);
    if (existing.length + count <= MAX_CHAT_ATTACHMENTS &&
      existing.reduce((total, file) => total + attachmentBytes(file), bytes) <= MAX_IMAGE_BYTES) return true;
    if (id === chatId) attachmentError = "Attach up to 16 files totaling 10 MB per message.";
    return false;
  }

  async function attachFiles(files: readonly File[], pasted = false): Promise<void> {
    if (!files.length) return;
    const id = chatId;
    if (files.some((file) => !validAttachmentName(file.name))) {
      attachmentError = "Choose files with valid names.";
      return;
    }
    const bytes = files.reduce((total, file) => total + file.size, 0);
    if (!fits(id, files.length, bytes)) return;
    attachmentError = "";
    readingFiles++;
    try {
      const target = textareaEl;
      const ticket = await approveDraftInput(id ?? OWNER_CHAT, files.map(file => chatFileSource(file, pasted)));
      if (!target.isConnected || target !== textareaEl || id !== chatId) return;
      const added = await Promise.all(files.map((file) => readChatFile(file, pasted)));
      if (target.isConnected && id === chatId && fits(id, added.length, bytes)) {
        setPending(id, [...pending(id), ...added.map(file => ticket ? {...file, intakeTicket: ticket} : file)]);
      }
    } catch (error) {
      if (id === chatId && !(error instanceof Error && error.message === "Input cancelled.")) {
        attachmentError = error instanceof Error ? error.message : "Could not read the selected files.";
      }
    } finally {
      readingFiles--;
    }
  }

  async function openFilePicker() {
    if(!isNativeApp()){filePicker.click();return;}
    try{await attachFiles((await pickChatFiles()).map(droppedNativeFile));}
    catch{attachmentError="Could not open the file picker.";}
  }

  function handleFileSelection(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    void attachFiles(Array.from(input.files ?? []));
    input.value = "";
  }

  function hasDropFiles(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes("Files") ?? false;
  }

  function allowFileDrop(event: DragEvent): void {
    if (!hasDropFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dropping = true;
  }

  function handleFileDrop(event: DragEvent): void {
    dropping = false;
    if (!hasDropFiles(event) && !event.dataTransfer?.files.length) return;
    event.preventDefault();
    void attachFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  async function admitPaste(insert: (ticket?:string) => void | Promise<void>) {
    const input=textareaEl, id=draftId;
    readingFiles++;
    attachmentError="";
    try {
      const ticket=await approveDraftInput(id);
      if (id === draftId && input.isConnected && input === textareaEl) await insert(ticket);
    } catch(error) {
      if(input.isConnected && error instanceof Error && error.message!=="Input cancelled.") attachmentError=error.message;
    } finally {readingFiles--;}
  }

  function handlePaste(event: ClipboardEvent): void {
    awaitingNativePaste = undefined;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.files ?? []);
    if (!files.length) {
      for (const item of Array.from(clipboard.items ?? [])) {
        const file = item.kind === "file" ? item.getAsFile() : null;
        if (file) files.push(file);
      }
    }
    const text=clipboard.getData("text/plain");
    if (!files.length && event.isTrusted && isNativeApp() && clipboard.types.includes("text/uri-list") &&
      /(?:^|[\r\n])file:\/\//i.test(clipboard.getData("text/uri-list"))) {
      event.preventDefault();
      awaitingNativePaste = {chatId, expires: Date.now() + 1500};
      return;
    }
    if (files.length) {
      event.preventDefault();
      void attachFiles(files, true);
    } else if (text) {
      event.preventDefault();
      const input=textareaEl;
      const value=input.value, start=input.selectionStart, end=input.selectionEnd;
      void admitPaste(ticket => {
        input.setRangeText(text,input.value===value?start:input.selectionStart,input.value===value?end:input.selectionEnd,"end");
        pastedDrafts.set(draftId,ticket);
        input.dispatchEvent(new Event("input",{bubbles:true}));
      });
    } else if (event.isTrusted && isNativeApp() && !clipboard.getData("text/plain")) {
      awaitingNativePaste = { chatId, expires: Date.now() + 1500 };
    }
  }

  function nativeFileDropped(event: Event): void {
    const drop = (event as CustomEvent<{
      phase: "enter" | "leave" | "start" | "finish";
      id?: number;
      files?: { name: string; data: string }[];
      error?: string;
    }>).detail;
    dropping = drop.phase === "enter";
    if (drop.phase === "start" && drop.id !== undefined) {
      nativeDrops.add(drop.id);
      readingFiles++;
      return;
    }
    if (drop.phase !== "finish" || drop.id === undefined || !nativeDrops.delete(drop.id)) return;
    readingFiles--;
    if (drop.error) {
      attachmentError = drop.error;
      return;
    }
    try {
      if (drop.files) void attachFiles(drop.files.map(droppedNativeFile));
    } catch {
      attachmentError = "Could not read the dropped files.";
    }
  }

  function nativeFilePasted(event: Event): void {
    const target = awaitingNativePaste;
    if (!target || target.chatId !== chatId || target.expires < Date.now() ||
      document.activeElement !== textareaEl) return;
    awaitingNativePaste = undefined;
    const {files, error} = (event as CustomEvent<{
      files?: {name: string; data: string; origin?: string}[];
      error?: string;
    }>).detail;
    if (error) attachmentError = error;
    else if (files?.length) void attachFiles(files.map(droppedNativeFile));
  }

  async function nativeImagePasted(event: Event): Promise<void> {
    const target = awaitingNativePaste;
    if (!target || target.chatId !== chatId || target.expires < Date.now() ||
      document.activeElement !== textareaEl) return;
    awaitingNativePaste = undefined;
    const data = (event as CustomEvent<unknown>).detail;
    if (typeof data !== "string" || !data) return;
    const image: ImageContentBlock = {
      type: "image",origin:"clipboard",
      source: { type: "base64", media_type: "image/png", data },
    };
    const bytes = attachmentBytes(image);
    if (!fits(target.chatId, 1, bytes)) return;
    attachmentError = "";
    readingFiles++;
    try {
      await admitPaste(async clipboardTicket => {
        const preview = await withThumbnail({...image,clipboardTicket});
        if (fits(target.chatId, 1, bytes)) setPending(target.chatId, [...pending(target.chatId), preview]);
      });
    } finally {
      readingFiles--;
    }
  }

</script>

<svelte:window
  ondragover={allowFileDrop}
  ondragleave={(event) => { if (!event.relatedTarget) dropping = false; }}
  ondragend={() => { dropping = false; }}
  ondrop={handleFileDrop}
/>

<div class="input-area chat-column" class:dropping>
  {#if ownerQuestion}
    {#key ownerQuestion.nonce}
      {@const annotation = ownerQuestion.annotation}
      {#if annotation}
        <BrowserAnnotation image={annotation} reply={replyToOwnerQuestion} />
        {#if ownerQuestion.error}<p role="alert">{ownerQuestion.error}</p>{/if}
      {:else}
      <form onsubmit={(event) => {
        event.preventDefault();
        const answer = new FormData(event.currentTarget).get("answer");
        if (typeof answer === "string" && answer.trim()) replyToOwnerQuestion(answer.trim());
      }}>
        <label style="white-space: pre-wrap">Agent question{"\n"}{ownerQuestion.message}
          <input name="answer" aria-label="Answer to the agent" maxlength="1000" required />
        </label>
        {#if ownerQuestion.error}<p role="alert">{ownerQuestion.error}</p>{/if}
        <button type="submit">Send answer</button>
        <button type="button" onclick={() => replyToOwnerQuestion(null)}>Skip</button>
      </form>
      {/if}
    {/key}
  {/if}
  {#if attachments.length > 0}
    <div class="draft-previews">
      <AttachmentRow attachments={chatAttachments(attachments)} chatId={draftId} onremove={discardAttachment} />
    </div>
  {/if}

  {#if attachmentError}<p class="mode-status" role="alert">{attachmentError}</p>{/if}
  {#if sentinel}
    <div class="mode-status" role="status">Sentinel mode · /sentinel to exit</div>
  {/if}

  <div class="input-bar">
    <input type="file" multiple hidden bind:this={filePicker} onchange={handleFileSelection} />
    <button type="button" class="attach-btn" title="Attach files" aria-label="Attach files" onclick={openFilePicker}>
      <Icon name="plus" size={20} />
    </button>
    <textarea
      aria-label="Message"
      bind:this={textareaEl}
      bind:value={inputText}
      onkeydown={handleKeydown}
      oninput={handleInput}
      onpaste={handlePaste}
      placeholder={sentinel ? "Ask Sentinel…" : "Send a message..."}
      rows="1"
      disabled={false}
    ></textarea>
    {#if !thinking || hasDraft}
      <button
        type="button"
        class="send-btn"
        onclick={handleSend}
        disabled={readingFiles > 0}
        aria-label={thinking && !sideCommand ? "Queue message" : "Send"}
        title={thinking && !sideCommand ? "Queue message" : "Send"}
      >
        <Icon name="send" size={18} />
      </button>
    {/if}
    {#if thinking}
      <button type="button" class="send-btn stop" onclick={handleStop} aria-label="Stop" title="Stop">
        <Icon name="stop" size={18} />
      </button>
    {/if}
  </div>
</div>

<style>
  .input-area {
    padding-block: var(--space-3);
  }

  .mode-status {
    margin-bottom: var(--space-1);
    font-size: var(--text-meta);
    color: var(--fg2);
  }

  .draft-previews { margin-bottom: var(--attachment-gap); }

  .attach-btn {
    display: grid;
    place-items: center;
    width: var(--control-height);
    height: var(--control-height);
    flex-shrink: 0;
    border-radius: 50%;
    color: var(--fg2);
  }

  .attach-btn:hover {
    background: var(--border);
    color: var(--fg);
  }

  .dropping .input-bar {
    outline: 2px dashed var(--accent);
    outline-offset: 3px;
  }

  .input-bar {
    display: flex;
    align-items: flex-end;
    gap: var(--space-2);
    background: var(--bg3);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: var(--space-2);
    transition: border-color var(--transition-normal);
  }

  .input-bar:has(textarea:focus) {
    border-color: var(--composer-focus-border);
  }

  @media (forced-colors: active) {
    .input-bar:has(textarea:focus) { border-color: Highlight; }
  }

  textarea {
    --focus-ring: none; /* The composer border indicates text focus. */
    flex: 1;
    min-width: 0;
    border: none;
    background: none;
    resize: none;
    padding: var(--space-1) 0;
    font-size: var(--text-body);
    line-height: var(--leading-body);
    color: var(--fg);
    max-height: 120px;
  }

  .send-btn {
    width: var(--control-height);
    height: var(--control-height);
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
