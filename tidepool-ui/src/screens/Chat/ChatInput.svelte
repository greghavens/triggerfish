<script lang="ts" module>
  import type { Snippet } from "svelte";
  import type { HTMLTextareaAttributes } from "svelte/elements";

  /** Textarea attributes and events a host may add; Chat owns placeholder, label and sizing. */
  export type ComposerField = Omit<HTMLTextareaAttributes, "value" | "class" | "rows" | "placeholder" | "aria-label">;

  /**
   * A conversation whose admission, queue and attachments live in the parent (Code).
   * ChatInput still renders the shared composer and its attach, send and stop controls.
   */
  export interface ComposerHost {
    thinking: boolean;
    hasDraft: boolean;
    /** Label the send control "Queue message". */
    queueing: boolean;
    sendDisabled: boolean;
    submit: () => void;
    stop: () => void;
    stopping?: boolean;
    attach?: { run: () => void; disabled?: boolean };
    fileDrop?: { scope: string; attach: (files: readonly File[]) => Promise<void> };
    field?: ComposerField;
    barClass?: string;
  }
</script>

<script lang="ts">
  import {
    attachmentBytes,
    chatAttachments,
    extractText,
    MAX_CHAT_ATTACHMENTS,
    type ChatAttachment,
    validAttachmentName,
    MAX_IMAGE_BYTES,
    type ImageContentBlock,
  } from "../../../../src/core/image/content.ts";
  import { chatFileSource, droppedNativeFile, readChatFile, withThumbnail } from "../../lib/chat_attachments.js";
  import AttachmentRow from "../../lib/components/AttachmentRow.svelte";
  import PendingPrompts from "../../lib/components/PendingPrompts.svelte";
  import ChatComposer from "./ChatComposer.svelte";
  import SessionStarter from "../../lib/components/SessionStarter.svelte";
  import { cancelGeneration, getThinking, getSentinelMode, getPendingAttachments, setPendingAttachments, ownerPromptQueue } from "../../lib/stores/chat.svelte.js";
  import BrowserAnnotation from "./BrowserAnnotation.svelte";
  import { getOwnerQuestion, replyToOwnerQuestion } from "../../lib/stores/chat.svelte.js";
  import { chatCommandName, submitChatInput } from "../../lib/chat_submit.js";
  import { approveDraftInput } from "../../lib/clipboard_intake.js";
  import { pastedDrafts, getDraft, getDraftAttachments, setDraft, setDraftAttachments, getThread, OWNER_CHAT, stopThread, threadPromptQueue,
    CHAT_STARTER, claimFirstSubmission, getCreatingChat, isStarterSubmitting, openStarterChat, showChatProblem,
    startChatFromStarter } from "../../lib/stores/chats.svelte.js";
  import { untrack } from "svelte";
  import { isConnected } from "../../lib/stores/websocket.svelte.js";
  import { pickChatFiles, isNativeApp } from "../../lib/tauri.js";

  let {
    chatId,
    active = true,
    host,
    value: inputText = $bindable(""),
    element: textareaEl = $bindable(),
    class: className = "",
    before,
    after,
    opening,
  }: {
    chatId?: string;
    /** False while this screen is mounted but hidden; it then takes no window file drops. */
    active?: boolean;
    host?: ComposerHost;
    value?: string;
    element?: HTMLTextAreaElement;
    class?: string;
    /** Host rows above the composer (queue, attachments, alerts). */
    before?: Snippet;
    /** Host rows below the composer (mentions, mode). */
    after?: Snippet;
    /**
     * Present a blank chat as the shared session opening form, with this model picker beneath
     * its prompt, in place of the composer. Submission and intake stay this component's.
     */
    opening?: Snippet;
  } = $props();
  let filePicker: HTMLInputElement;
  let dropping = $state(false);
  const nativeDrops = new Set<number>();
  let attachmentError = $state("");
  let readingFiles = $state(0);
  let awaitingNativePaste: { chatId?: string; expires: number } | undefined;

  const draftId = $derived(chatId ?? OWNER_CHAT);
  const dropScope = $derived(host ? host.fileDrop?.scope : draftId);
  $effect(() => { if (!host) inputText = getDraft(draftId); });
  $effect(() => {
    if (host || !isNativeApp()) return;
    window.addEventListener("tidepool-native-file-paste", nativeFilePasted);
    window.addEventListener("tidepool-native-image-paste", nativeImagePasted);
    return () => {
      window.removeEventListener("tidepool-native-file-paste", nativeFilePasted);
      window.removeEventListener("tidepool-native-image-paste", nativeImagePasted);
    };
  });
  $effect(() => {
    const scope = dropScope;
    if (!active || !scope || !isNativeApp()) return;
    const receive = (event: Event) => {
      if (active && scope === dropScope) nativeFileDropped(event);
    };
    window.addEventListener("tidepool-native-file-drop", receive);
    return () => {
      window.removeEventListener("tidepool-native-file-drop", receive);
      readingFiles -= nativeDrops.size;
      nativeDrops.clear();
      dropping = false;
    };
  });

  // A host owns its own conversation state, so none of the Chat stores apply to it.
  const thread = $derived(!host && chatId ? getThread(chatId) : undefined);
  const thinking = $derived(host ? host.thinking : chatId ? !!(thread?.running || thread?.pending) : getThinking());
  const sentinel = $derived(host ? undefined : chatId ? thread?.sentinel : getSentinelMode());
  const attachments = $derived(host ? [] : chatId ? getDraftAttachments(chatId) : getPendingAttachments());
  const ownerQuestion = $derived(host || chatId ? null : getOwnerQuestion());
  const sideCommand = $derived(!!chatCommandName(inputText));

  // The starter draft has no chat until a first submission, paste or file selection creates one; it is held while that runs.
  const starter = $derived(!host && chatId === CHAT_STARTER);
  const starting = $derived(starter && getCreatingChat());
  const queued = $derived(host ? undefined : chatId ? threadPromptQueue(chatId) : ownerPromptQueue());
  const hasDraft = $derived(host ? host.hasDraft : Boolean(inputText.trim()) || attachments.length > 0);
  const sendDisabled = $derived(!!host?.sendDisabled || readingFiles > 0 || starting);
  const queueing = $derived(host ? host.queueing : thinking && !sideCommand);
  const stopping = $derived(host?.stopping ?? false);
  const field: ComposerField = $derived(host ? host.field ?? {} :
    { onkeydown: handleKeydown, oninput: handleInput, onpaste: handlePaste, readonly: starting });

  // A chat created by the starter sends the moved draft through the ordinary send once it loads.
  $effect(() => {
    if (!host && chatId && thread?.loaded && claimFirstSubmission(chatId)) untrack(handleSend);
  });

  const ATTACHMENT_LIMIT = "Attach up to 16 files totaling 10 MB per message.";

  /** Report an intake problem here, or on the Chat screen once the starter has given way to its chat. */
  function reportIntake(message: string) {
    if (starter && !textareaEl?.isConnected) showChatProblem(message);
    else attachmentError = message;
  }

  /**
   * Starter files are classified for the chat the starter creates, then read and
   * added to that chat's draft, whichever chat is shown by then.
   */
  async function attachToStarterChat(files: readonly File[], pasted: boolean, bytes: number) {
    const id = await openStarterChat();
    const ticket = await approveDraftInput(id, files.map(file => chatFileSource(file, pasted)));
    const added = await Promise.all(files.map((file) => readChatFile(file, pasted)));
    if (!fits(id, added.length, bytes)) {
      reportIntake(ATTACHMENT_LIMIT);
      return;
    }
    setDraftAttachments(id, [...getDraftAttachments(id), ...added.map(file => ticket ? {...file, intakeTicket: ticket} : file)]);
  }

  /** Insert approved text at the starter's selection, or after the draft if it has changed since. */
  function insertIntoDraft(id: string, text: string, typed: string, start: number, end: number) {
    const draft = getDraft(id);
    setDraft(id, draft === typed ? typed.slice(0, start) + text + typed.slice(end) : draft + text);
  }

  function handleStop(): void {
    if (host) host.stop();
    else if (chatId) stopThread(chatId);
    else cancelGeneration();
  }

  function handleSend(): void {
    if (readingFiles) return;
    if (host) {
      host.submit();
      return;
    }
    if (!isConnected()) return;
    if (!hasDraft) return;
    if (starter) {
      startChatFromStarter();
      return;
    }
    const id = draftId;
    if (!submitChatInput(inputText, chatId, pastedDrafts.has(id), pastedDrafts.get(id))) return;
    pastedDrafts.delete(id);
    inputText = "";
    setDraft(id, "");
  }

  function handleKeydown(e: KeyboardEvent): void {
    const pasteShortcut =
      (e.ctrlKey && !e.shiftKey && (e.code === "KeyV" || e.key.toLowerCase() === "v")) ||
      (e.shiftKey && !e.ctrlKey && e.key === "Insert");
    if (e.isTrusted && isNativeApp() && !e.altKey && !e.metaKey && pasteShortcut) {
      awaitingNativePaste = { chatId, expires: Date.now() + 1500 };
    }
  }

  function handleInput(): void {
    if (!textareaEl?.value) pastedDrafts.delete(draftId);
    if (textareaEl) setDraft(draftId, textareaEl.value);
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
    if (id === chatId) attachmentError = ATTACHMENT_LIMIT;
    return false;
  }

  async function attachFiles(files: readonly File[], pasted = false): Promise<void> {
    if (!files.length || (starter && isStarterSubmitting())) return;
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
      if (starter) {
        await attachToStarterChat(files, pasted, bytes);
        return;
      }
      const target = textareaEl;
      const ticket = await approveDraftInput(id ?? OWNER_CHAT, files.map(file => chatFileSource(file, pasted)));
      if (!target?.isConnected || target !== textareaEl || id !== chatId) return;
      const added = await Promise.all(files.map((file) => readChatFile(file, pasted)));
      if (target.isConnected && id === chatId && fits(id, added.length, bytes)) {
        setPending(id, [...pending(id), ...added.map(file => ticket ? {...file, intakeTicket: ticket} : file)]);
      }
    } catch (error) {
      if (id === chatId && !(error instanceof Error && error.message === "Input cancelled.")) {
        reportIntake(error instanceof Error ? error.message : "Could not read the selected files.");
      }
    } finally {
      readingFiles--;
    }
  }

  async function openFilePicker() {
    if (!isNativeApp()) { filePicker.click(); return; }
    const id = chatId;
    const target = textareaEl;
    const current = () => active && chatId === id && target?.isConnected && target === textareaEl;
    try {
      const files = await pickChatFiles();
      if (current()) await attachFiles(files.map(droppedNativeFile));
    } catch (error) {
      if (current()) attachmentError = error instanceof Error ? error.message : "Could not open the file picker.";
    }
  }

  function handleFileSelection(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    void attachFiles(Array.from(input.files ?? []));
    input.value = "";
  }

  function hasDropFiles(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes("Files") ?? false;
  }

  function attachDroppedFiles(files: readonly File[]) {
    if (host) return host.fileDrop?.attach(files);
    return attachFiles(files);
  }

  function allowFileDrop(event: DragEvent): void {
    if (!active || !dropScope || !hasDropFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dropping = true;
  }

  function handleFileDrop(event: DragEvent): void {
    dropping = false;
    if (!active || !dropScope || (!hasDropFiles(event) && !event.dataTransfer?.files.length)) return;
    event.preventDefault();
    void attachDroppedFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  /** `insert` receives the ticket and the draft it was approved for: the starter's created chat, else this one. */
  async function admitPaste(insert: (ticket: string | undefined, id: string) => void | Promise<void>) {
    const input=textareaEl, id=draftId;
    if (starter && isStarterSubmitting()) return;
    readingFiles++;
    attachmentError="";
    try {
      const target = starter ? await openStarterChat() : id;
      const ticket=await approveDraftInput(target);
      if (starter || (id === draftId && input?.isConnected && input === textareaEl)) await insert(ticket, target);
    } catch(error) {
      if((starter || input?.isConnected) &&error instanceof Error && error.message!=="Input cancelled.") reportIntake(error.message);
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
    } else if (text && textareaEl) {
      event.preventDefault();
      const input=textareaEl;
      const value=input.value, start=input.selectionStart, end=input.selectionEnd;
      void admitPaste((ticket, id) => {
        if (id !== draftId) {
          insertIntoDraft(id, text, value, start, end);
          pastedDrafts.set(id, ticket);
          return;
        }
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
    dropping = active && drop.phase === "enter";
    if (drop.phase === "start" && drop.id !== undefined) {
      if (!active) return;
      nativeDrops.add(drop.id);
      readingFiles++;
      return;
    }
    if (drop.phase !== "finish" || drop.id === undefined || !nativeDrops.delete(drop.id)) return;
    readingFiles--;
    if (!active) return;
    if (drop.error) {
      attachmentError = drop.error;
      return;
    }
    try {
      if (drop.files) void attachDroppedFiles(drop.files.map(droppedNativeFile));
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
      await admitPaste(async (clipboardTicket, id) => {
        const preview = await withThumbnail({...image,clipboardTicket});
        const into = id === draftId ? target.chatId : id;
        if (fits(into, 1, bytes)) setPending(into, [...pending(into), preview]);
        else if (into !== chatId) reportIntake(ATTACHMENT_LIMIT);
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

<input type="file" multiple hidden bind:this={filePicker} onchange={handleFileSelection} />
{#if opening && !host}
  <SessionStarter class={dropping ? "dropping" : ""} submit={handleSend} model={opening} {...field}
    aria-label="Message" placeholder={sentinel ? "Ask Sentinel…" : "Send a message..."}
    bind:element={textareaEl} bind:value={inputText}>
    {#snippet inset()}
      {#if attachments.length > 0}
        <AttachmentRow attachments={chatAttachments(attachments)} chatId={draftId} onremove={discardAttachment} />
      {/if}
    {/snippet}
    {#snippet footer()}
      {#if attachmentError}<p role="alert">{attachmentError}</p>{/if}
    {/snippet}
  </SessionStarter>
{:else}
<div class="input-area chat-column {className}" class:dropping>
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
  {#if queued && !ownerQuestion}
    {#key `${draftId}:${queued.binding}:${!!sentinel}:${!!thread?.jailed}`}
      <PendingPrompts items={queued.items} text={(item) => extractText(item.content)}
        attachments={(item) => chatAttachments(item.content).map(({ name }) => name)}
        disabled={!isConnected()} edit={queued.edit} sendNow={queued.sendNow} setEditing={queued.setEditing}
        focusComposer={() => textareaEl?.focus()} />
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

  {@render before?.()}

  <ChatComposer class={host?.barClass} attach={host ? host.attach : { run: openFilePicker, disabled: starting }}
    send={!thinking || hasDraft ? {
      run: handleSend, disabled: sendDisabled,
      label: queueing ? "Queue message" : "Send",
    } : undefined}
    stop={thinking ? { run: handleStop, disabled: stopping, label: stopping ? "Stopping…" : "Stop" } : undefined}
    {...field}
    aria-label="Message"
    bind:element={textareaEl}
    bind:value={inputText}
    submit={handleSend}
    placeholder={sentinel ? "Ask Sentinel…" : "Send a message..."}
  />
  {@render after?.()}
</div>
{/if}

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

  .dropping :global(.input-bar), :global(.session-opening.dropping .launch-composer) {
    outline: 2px dashed var(--accent);
    outline-offset: 3px;
  }
</style>
