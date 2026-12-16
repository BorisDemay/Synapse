/**
 * Lets a native shell ask open editors to persist their drafts now, for
 * instance before the app goes to the background or locks the vault
 * (ADR 0027). Each handler returns once its draft is saved to the encrypted
 * outbox; `requestDraftFlush` settles when all of them have.
 *
 * Contract: call it once input has stopped (the app is hidden). Edits that
 * arrive during the flush are saved too; it reports `false`, never a false
 * success, when a save failed or is still pending. A keyboard composition
 * (IME) still open at that moment is not committed by the editor and is not
 * saved.
 */
type DraftFlushHandler = () => Promise<boolean>;

const handlers = new Set<DraftFlushHandler>();

export function onDraftFlushRequested(handler: DraftFlushHandler): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

/** Resolves `true` when every draft was saved, `false` if one failed. */
export async function requestDraftFlush(): Promise<boolean> {
  const results = await Promise.allSettled(
    // async wrapper: a handler that throws synchronously still lets the
    // others run, and counts as a failed save.
    [...handlers].map(async (handler) => handler()),
  );
  return results.every(
    (result) => result.status === "fulfilled" && result.value === true,
  );
}
