import { requestDraftFlush } from "../../../web/src/platform/draft-flush";
import { resetSecretInputs } from "../../../web/src/platform/secret-inputs";
import { setSyncGate } from "../../../web/src/platform/sync-gate";

/** Time in the background after which the vault locks on return. */
export const LOCK_AFTER_MS = 5 * 60 * 1000;

/** Class on <html> that covers the content while the app is backgrounded. */
export const BACKGROUNDED_CLASS = "app-backgrounded";

export interface LifecycleOptions {
  vault: { isUnlocked: boolean; lock(): void };
  /** Shows the unlock screen once the vault is locked. */
  showUnlock: () => Promise<unknown>;
  now?: () => number;
  doc?: Document;
}

/**
 * Locks the vault when the app returns after `LOCK_AFTER_MS` in the
 * background (ADR 0027). The check runs on return, not on a timer: Android
 * freezes the timers of a backgrounded app. A clock that went backwards also
 * locks.
 *
 * Synchronization is held from the moment the app leaves until the lock
 * decision is done, whatever wakes it (the gate is asked by every sync and
 * reports the return itself). On a long absence the content stays covered
 * while drafts that Android froze mid-save are finished with the key still
 * in memory; then the vault locks, which also cancels an unlock that was
 * still deriving its key, and forms forget what was typed.
 */
export function installLifecycle(options: LifecycleOptions): () => void {
  const doc = options.doc ?? document;
  const now = options.now ?? Date.now;
  const cover = doc.documentElement.classList;
  let hiddenAt: number | null = null;
  let locking = false;

  function leave(): void {
    hiddenAt = now();
    cover.add(BACKGROUNDED_CLASS);
    void requestDraftFlush();
  }

  /** The lock decision on return; starts once, whatever reports the return. */
  function resume(): void {
    if (hiddenAt === null) return;
    const away = now() - hiddenAt;
    hiddenAt = null;
    // A lock still in progress keeps the cover on, whatever this return is.
    if (locking) return;
    if (away >= 0 && away < LOCK_AFTER_MS) {
      cover.remove(BACKGROUNDED_CLASS);
      return;
    }
    locking = true;
    void lockAfterLongAbsence();
  }

  async function lockAfterLongAbsence(): Promise<void> {
    const wasUnlocked = options.vault.isUnlocked;
    try {
      if (wasUnlocked) await requestDraftFlush();
    } finally {
      options.vault.lock();
      resetSecretInputs();
      locking = false;
    }
    if (wasUnlocked) await options.showUnlock().catch(() => undefined);
    // Gone to the background again meanwhile: keep the cover on.
    if (doc.visibilityState !== "hidden") cover.remove(BACKGROUNDED_CLASS);
  }

  function onVisibilityChange(): void {
    if (doc.visibilityState === "hidden") leave();
    else resume();
  }

  doc.addEventListener("visibilitychange", onVisibilityChange);
  // Started while already hidden (screen off, launched behind the lock
  // screen): no visibilitychange will report the departure.
  if (doc.visibilityState === "hidden") leave();
  setSyncGate(() => {
    if (doc.visibilityState === "hidden") return false;
    resume();
    return !locking;
  });
  return () => {
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    setSyncGate();
  };
}
