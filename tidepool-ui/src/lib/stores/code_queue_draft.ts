/** Store only reconciliation metadata in the browser. Prompt text stays on the gateway until restored. */
export interface QueueDraftIntent {
  queueId: string;
  version: number;
  token: string;
  applied?: true;
}

export function queueDraftKey({ project, worktree, session }: {
  project: string;
  worktree: string;
  session: string;
}) {
  return "triggerfish.codeQueueDraft." + JSON.stringify([project, worktree, session]);
}

export function readQueueDraft(key: string): QueueDraftIntent | undefined {
  const raw = localStorage.getItem(key);
  if (raw === null) return;
  const intent = JSON.parse(raw) as QueueDraftIntent;
  if (typeof intent.queueId !== "string" || typeof intent.token !== "string" ||
    !Number.isSafeInteger(intent.version) || intent.version < 0) {
    throw Error("The saved queue draft status is unavailable.");
  }
  return intent;
}

/** Hold ownership of an in-memory draft until confirmation or page teardown. */
export function holdQueueDraft(key: string): Promise<(() => void) | undefined> {
  const acquired = Promise.withResolvers<(() => void) | undefined>();
  const released = Promise.withResolvers<void>();
  void navigator.locks.request(key + ":live", { ifAvailable: true }, async (lock) => {
    acquired.resolve(lock ? released.resolve : undefined);
    if (lock) await released.promise;
  }).catch(acquired.reject);
  return acquired.promise;
}
