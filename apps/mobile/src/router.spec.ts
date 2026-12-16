import { describe, expect, it } from "vitest";

import { createAppRouter } from "./router";

describe("mobile routes", () => {
  it("sends a signed-out user to login and a locked vault to unlock", async () => {
    const auth = { isAuthenticated: false };
    const vault = { isUnlocked: false };
    const router = createAppRouter(auth, vault, { memory: true });
    await router.push("/vault");
    await router.isReady();
    expect(router.currentRoute.value.path).toBe("/login");

    auth.isAuthenticated = true;
    await router.push("/vault");
    expect(router.currentRoute.value.path).toBe("/unlock");
  });

  it("keeps the sign-in pages out of an open session, whatever the spelling", async () => {
    const router = createAppRouter(
      { isAuthenticated: true },
      { isUnlocked: true },
      { memory: true },
    );
    for (const path of ["/login", "/LOGIN/", "/register/", "/Register"]) {
      await router.push(path);
      expect(router.currentRoute.value.path).toBe("/vault");
    }
  });

  it("has no admin console, even for an administrator", async () => {
    const router = createAppRouter(
      { isAuthenticated: true },
      { isUnlocked: true },
      { memory: true },
    );
    await router.push("/admin");
    await router.isReady();
    expect(router.currentRoute.value.path).toBe("/vault");
  });
});
