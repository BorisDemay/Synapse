import { afterEach, describe, expect, it, vi } from "vitest";

import { onDraftFlushRequested } from "../../../web/src/platform/draft-flush";
import { onSecretInputsReset } from "../../../web/src/platform/secret-inputs";
import { syncAllowed } from "../../../web/src/platform/sync-gate";
import {
  BACKGROUNDED_CLASS,
  LOCK_AFTER_MS,
  installLifecycle,
} from "./lifecycle";

function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("mobile lifecycle", () => {
  let uninstall: (() => void) | undefined;
  let stopFlush: (() => void) | undefined;

  afterEach(() => {
    uninstall?.();
    stopFlush?.();
    setVisibility("visible");
    document.documentElement.classList.remove(BACKGROUNDED_CLASS);
  });

  function setup() {
    let time = 0;
    const vault = {
      isUnlocked: true,
      lock: vi.fn(() => (vault.isUnlocked = false)),
    };
    const showUnlock = vi.fn(async () => undefined);
    const flush = vi.fn(async () => true);
    stopFlush = onDraftFlushRequested(flush);
    uninstall = installLifecycle({ now: () => time, showUnlock, vault });
    return {
      flush,
      setTime: (value: number) => (time = value),
      showUnlock,
      vault,
    };
  }

  it("saves drafts and hides the content when the app leaves", async () => {
    const { flush } = setup();
    setVisibility("hidden");
    await settle();

    expect(flush).toHaveBeenCalledOnce();
    expect(document.documentElement.classList).toContain(BACKGROUNDED_CLASS);
  });

  it("locks before showing anything after five minutes away", async () => {
    const { setTime, showUnlock, vault } = setup();
    setVisibility("hidden");
    await settle();
    setTime(LOCK_AFTER_MS);
    setVisibility("visible");
    // Until the lock is done, no sync may run and the cover stays on.
    expect(syncAllowed()).toBe(false);
    expect(document.documentElement.classList).toContain(BACKGROUNDED_CLASS);
    await settle();

    expect(vault.lock).toHaveBeenCalledOnce();
    expect(showUnlock).toHaveBeenCalledOnce();
    expect(document.documentElement.classList).not.toContain(
      BACKGROUNDED_CLASS,
    );
  });

  it("keeps the cover on when the app leaves again while unlocking shows", async () => {
    const { setTime, showUnlock } = setup();
    let finish: (() => void) | undefined;
    showUnlock.mockImplementation(
      () =>
        new Promise<undefined>(
          (resolve) => (finish = () => resolve(undefined)),
        ),
    );
    setVisibility("hidden");
    await settle();
    setTime(LOCK_AFTER_MS);
    setVisibility("visible");
    setVisibility("hidden");
    finish?.();
    await settle();

    expect(document.documentElement.classList).toContain(BACKGROUNDED_CLASS);
  });

  it("holds synchronization while hidden and locks first when a sync wakes on return", async () => {
    const { setTime, vault } = setup();
    setVisibility("hidden");
    await settle();
    expect(syncAllowed()).toBe(false);
    setTime(LOCK_AFTER_MS);
    // The page is visible again, but a timer or `online` fires before
    // `visibilitychange` reaches the lifecycle.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    // The gate reports the return itself and holds the sync until locked.
    expect(syncAllowed()).toBe(false);
    // The event that follows does not start a second lock.
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(vault.lock).toHaveBeenCalledOnce();
    expect(vault.isUnlocked).toBe(false);
    expect(syncAllowed()).toBe(true);
  });

  it("cancels an unlock still running when the long absence ends", async () => {
    const { setTime, showUnlock, vault } = setup();
    vault.isUnlocked = false;
    setVisibility("hidden");
    await settle();
    setTime(LOCK_AFTER_MS);
    setVisibility("visible");
    await settle();

    // lock() invalidates any unlock ticket taken before the absence.
    expect(vault.lock).toHaveBeenCalledOnce();
    expect(showUnlock).not.toHaveBeenCalled();
  });

  it("clears passwords typed before a long absence", async () => {
    const { setTime } = setup();
    const cleared = vi.fn();
    const stop = onSecretInputsReset(cleared);
    setVisibility("hidden");
    await settle();
    setTime(LOCK_AFTER_MS);
    setVisibility("visible");
    await settle();
    stop();

    expect(cleared).toHaveBeenCalledOnce();
  });

  it("finishes a draft save frozen by Android before locking", async () => {
    const { flush, setTime, vault } = setup();
    let release: (() => void) | undefined;
    setVisibility("hidden");
    await settle();
    // The save started on leaving was frozen; the one on return waits too.
    flush.mockImplementation(
      () => new Promise<boolean>((resolve) => (release = () => resolve(true))),
    );
    setTime(LOCK_AFTER_MS);
    setVisibility("visible");
    await settle();
    expect(vault.lock).not.toHaveBeenCalled();
    release?.();
    await settle();
    expect(vault.lock).toHaveBeenCalledOnce();
  });

  it("keeps the cover on through a quick round trip while locking", async () => {
    const { flush, setTime, vault } = setup();
    const pending: (() => void)[] = [];
    setVisibility("hidden");
    await settle();
    flush.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          pending.push(() => resolve(true));
        }),
    );
    setTime(LOCK_AFTER_MS);
    setVisibility("visible");
    await settle();
    // Away and back within seconds while the long-absence lock still runs.
    setVisibility("hidden");
    setTime(LOCK_AFTER_MS + 1_000);
    setVisibility("visible");
    await settle();
    expect(vault.isUnlocked).toBe(true);
    expect(document.documentElement.classList).toContain(BACKGROUNDED_CLASS);

    for (const release of pending) release();
    await settle();
    expect(vault.lock).toHaveBeenCalledOnce();
    expect(document.documentElement.classList).not.toContain(
      BACKGROUNDED_CLASS,
    );
  });

  it("locks when the clock went backwards", async () => {
    const { setTime, vault } = setup();
    setTime(10_000);
    setVisibility("hidden");
    await settle();
    setTime(5_000);
    setVisibility("visible");
    await settle();
    expect(vault.lock).toHaveBeenCalledOnce();
  });

  it("treats an app started while hidden as already away", async () => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    const { setTime, vault } = setup();
    await settle();
    expect(document.documentElement.classList).toContain(BACKGROUNDED_CLASS);
    expect(syncAllowed()).toBe(false);
    setTime(LOCK_AFTER_MS);
    setVisibility("visible");
    await settle();
    expect(vault.lock).toHaveBeenCalledOnce();
  });

  it("keeps the vault open after a short absence", async () => {
    const { setTime, showUnlock, vault } = setup();
    setVisibility("hidden");
    await settle();
    setTime(LOCK_AFTER_MS - 1);
    setVisibility("visible");
    await settle();

    expect(vault.lock).not.toHaveBeenCalled();
    expect(showUnlock).not.toHaveBeenCalled();
    expect(document.documentElement.classList).not.toContain(
      BACKGROUNDED_CLASS,
    );
  });
});
