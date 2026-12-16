import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const mainSource = readFileSync("src/main.ts", "utf8");

describe("mobile bootstrap", () => {
  it("turns off what ADR 0027 keeps off the phone before anything runs", () => {
    expect(mainSource).toMatch(
      /installClientCapabilities\(\{\s*administration: false,\s*assistant: false,\s*automaticTrustedUnlock: false,\s*plaintextTransfer: false,\s*\}\)/u,
    );
    expect(mainSource.indexOf("installClientCapabilities(")).toBeLessThan(
      mainSource.indexOf("createApp("),
    );
  });

  it("uses a fail-closed bridge bound only to the profile's instance", () => {
    expect(mainSource).toContain(
      "installDesktopFetchBridge({ defaultInstanceUrl: null, failClosed: true });",
    );
    expect(mainSource).not.toContain("instanceUrl:");
  });

  it("decides the lock before the sync coordinator can react", () => {
    const lifecycle = mainSource.indexOf("installLifecycle(");
    const coordinator = mainSource.indexOf("startSyncCoordinator(");
    expect(lifecycle).toBeGreaterThan(-1);
    expect(coordinator).toBeGreaterThan(-1);
    expect(lifecycle).toBeLessThan(coordinator);
  });

  it("reconciles the instance binding before restoring the session", () => {
    expect(mainSource).toContain(
      "if (bindingChecked) await auth.restoreSession()",
    );
    const reconcile = mainSource.indexOf("await reconcileInstanceBinding()");
    const restore = mainSource.indexOf("auth.restoreSession()");
    expect(reconcile).toBeGreaterThan(-1);
    expect(reconcile).toBeLessThan(restore);
  });

  it("never unlocks the vault at startup", () => {
    expect(mainSource).not.toContain("tryUnlockFromTrustedDevice");
    expect(mainSource).not.toContain("unlockWithTrustedDevice");
  });
});
