import { describe, expect, it } from "vitest";

import {
  installClientCapabilities,
  resetClientCapabilitiesForTests,
} from "./platform/capabilities";
import { createAppRouter } from "./router";

describe("application routes", () => {
  it("redirects an unauthenticated visitor to login", async () => {
    const auth = { isAuthenticated: false };
    const vault = { hasEncryptedVault: true, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/vault");
    await router.isReady();

    expect(router.currentRoute.value.path).toBe("/login");
    expect(router.currentRoute.value.query.redirect).toBe("/vault");
  });

  it("redirects an authenticated visitor with a locked vault to unlock", async () => {
    const auth = { isAuthenticated: true };
    const vault = { hasEncryptedVault: false, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/vault");
    await router.isReady();

    expect(router.currentRoute.value.path).toBe("/unlock");
    expect(router.currentRoute.value.query.redirect).toBe("/vault");
  });

  it("allows an unauthenticated visitor to open the register page", async () => {
    const auth = { isAuthenticated: false };
    const vault = { hasEncryptedVault: false, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/register");
    await router.isReady();

    expect(router.currentRoute.value.fullPath).toBe("/register");
  });

  it("skips the login form when the account session is already valid", async () => {
    const auth = { isAuthenticated: true };
    const vault = { hasEncryptedVault: true, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/login");
    await router.isReady();

    expect(router.currentRoute.value.fullPath).toBe("/unlock");
  });

  it("lands an administrator without an unlocked vault on the admin console", async () => {
    const auth = { isAdmin: true, isAuthenticated: true };
    const vault = { hasEncryptedVault: false, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/login");
    await router.isReady();
    expect(router.currentRoute.value.fullPath).toBe("/admin");

    await router.push("/admin");
    expect(router.currentRoute.value.fullPath).toBe("/admin");
  });

  it("keeps the admin console out of reach when the shell turns administration off", async () => {
    installClientCapabilities({ administration: false });
    try {
      const auth = { isAdmin: true, isAuthenticated: true };
      const vault = { hasEncryptedVault: false, isUnlocked: false };
      const router = createAppRouter(auth, vault, { memory: true });

      await router.push("/login");
      await router.isReady();
      expect(router.currentRoute.value.fullPath).toBe("/unlock");

      for (const path of ["/admin", "/admin/", "/ADMIN"]) {
        await router.push(path);
        expect(router.currentRoute.value.fullPath).toBe("/unlock");
      }
    } finally {
      resetClientCapabilitiesForTests();
    }
  });

  it("keeps the admin console out of reach for a regular account", async () => {
    const auth = { isAdmin: false, isAuthenticated: true };
    const vault = { hasEncryptedVault: false, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/admin");
    await router.isReady();

    // Un compte ordinaire retombe sur le déverrouillage : la console
    // d'administration n'est pas une destination à reprendre après coup.
    expect(router.currentRoute.value.fullPath).toBe("/unlock");
  });

  it("sends an authenticated administrator to the vault once it is unlocked", async () => {
    const auth = { isAdmin: true, isAuthenticated: true };
    const vault = { hasEncryptedVault: true, isUnlocked: true };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/login");
    await router.isReady();

    expect(router.currentRoute.value.fullPath).toBe("/vault");
  });

  it("transporte la note demandée jusqu'à l'écran de connexion", async () => {
    const auth = { isAuthenticated: false };
    const vault = { hasEncryptedVault: true, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/vault?note=note-1");
    await router.isReady();

    expect(router.currentRoute.value.path).toBe("/login");
    expect(router.currentRoute.value.query.redirect).toBe("/vault?note=note-1");
  });

  it("transporte la note demandée jusqu'au déverrouillage du coffre", async () => {
    const auth = { isAuthenticated: true };
    const vault = { hasEncryptedVault: true, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });

    await router.push("/vault?note=note-1");
    await router.isReady();

    expect(router.currentRoute.value.path).toBe("/unlock");
    expect(router.currentRoute.value.query.redirect).toBe("/vault?note=note-1");
  });

  it("ouvre la note demandée dès que le coffre est déverrouillé", async () => {
    const auth = { isAuthenticated: true };
    const vault = { hasEncryptedVault: true, isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });
    await router.push("/vault?note=note-1");
    await router.isReady();

    vault.isUnlocked = true;
    await router.push("/vault?note=note-1");

    expect(router.currentRoute.value.fullPath).toBe("/vault?note=note-1");
  });

  it("no longer serves the retired design and /vault-next routes", async () => {
    const unlocked = createAppRouter(
      { isAuthenticated: true },
      { hasEncryptedVault: true, isUnlocked: true },
      { memory: true },
    );
    for (const path of ["/vault-next", "/design", "/design/1", "/design/2"]) {
      await unlocked.push(path);
      await unlocked.isReady();
      expect(unlocked.currentRoute.value.path).toBe("/vault");
    }
  });
});
