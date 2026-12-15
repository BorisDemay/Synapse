import "fake-indexeddb/auto";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as offlineCache from "../offline/cache";
import { rememberSessionUser, resetOfflineDbHandle } from "../offline/cache";
import { LogoutIncompleteError, useAuthStore } from "./auth";
import { useVaultStore } from "./vault";

describe("auth store", () => {
  beforeEach(() => {
    resetOfflineDbHandle();
    indexedDB.deleteDatabase("synapse-offline-v1");
    resetOfflineDbHandle();
    setActivePinia(createPinia());
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("window", {
      location: { origin: "https://synapse.local" },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the server session cookie when logging in", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ user_id: "0198e5de-1111-7222-8333-444455556666" }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        ),
      );

    const auth = useAuthStore();
    await auth.login("alice@example.test", "correct horse battery staple");

    expect(fetch).toHaveBeenNthCalledWith(1, "/auth/login", {
      body: JSON.stringify({
        email: "alice@example.test",
        password: "correct horse battery staple",
      }),
      credentials: "include",
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(auth.isAuthenticated).toBe(true);
    expect(auth.userId).toBe("0198e5de-1111-7222-8333-444455556666");
  });

  it("restores the account role without persisting it or any session secret", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          email: "admin@example.test",
          is_admin: true,
          user_id: "0198e5de-1111-7222-8333-444455556666",
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
    );

    const auth = useAuthStore();
    await expect(auth.restoreSession()).resolves.toBe(true);

    expect(auth.email).toBe("admin@example.test");
    expect(auth.isAdmin).toBe(true);
    expect(JSON.stringify(auth.$state)).not.toContain("session=");
  });

  it("creates an invitation with the browser origin and keeps the token transient", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          email: "invitee@example.test",
          email_sent: true,
          expires_at: "2026-09-12T00:00:00+00:00",
          is_admin: false,
          token: "one-time-invitation-token",
        }),
        { headers: { "content-type": "application/json" }, status: 201 },
      ),
    );

    const invitation = await useAuthStore().createInvitation(
      "invitee@example.test",
    );

    expect(fetch).toHaveBeenCalledWith("/auth/invitations", {
      body: JSON.stringify({
        email: "invitee@example.test",
        is_admin: false,
      }),
      credentials: "include",
      headers: {
        Origin: "https://synapse.local",
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(invitation.token).toBe("one-time-invitation-token");
    expect(invitation.emailSent).toBe(true);
    expect(invitation.isAdmin).toBe(false);
  });

  it("invites an administrator when the role is requested", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          email: "invitee-admin@example.test",
          email_sent: false,
          expires_at: "2026-09-12T00:00:00+00:00",
          is_admin: true,
          token: "admin-invitation-token",
        }),
        { headers: { "content-type": "application/json" }, status: 201 },
      ),
    );

    const invitation = await useAuthStore().createInvitation(
      "invitee-admin@example.test",
      true,
    );

    expect(fetch).toHaveBeenCalledWith("/auth/invitations", {
      body: JSON.stringify({
        email: "invitee-admin@example.test",
        is_admin: true,
      }),
      credentials: "include",
      headers: {
        Origin: "https://synapse.local",
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(invitation.isAdmin).toBe(true);
    expect(invitation.emailSent).toBe(false);
  });

  it("asks the server to remember this device without storing secrets", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ user_id: "0198e5de-1111-7222-8333-444455556666" }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        ),
      );

    const auth = useAuthStore();
    await auth.login("alice@example.test", "correct horse battery staple", {
      rememberDevice: true,
    });

    expect(fetch).toHaveBeenNthCalledWith(1, "/auth/login", {
      body: JSON.stringify({
        email: "alice@example.test",
        password: "correct horse battery staple",
        remember_device: true,
      }),
      credentials: "include",
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(localStorage.length).toBe(0);
    expect(JSON.stringify(auth.$state)).not.toMatch(/session=/);
    expect(JSON.stringify(auth.$state)).not.toContain("correct horse");
  });

  it("restores an opaque session without secrets", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({ user_id: "0198e5de-1111-7222-8333-444455556666" }),
        {
          headers: { "content-type": "application/json" },
          status: 200,
        },
      ),
    );
    const auth = useAuthStore();
    await expect(auth.restoreSession()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("/v1/session", {
      credentials: "include",
    });
    expect(auth.isAuthenticated).toBe(true);
  });

  it("forgets the offline session marker once the server rejects the session", async () => {
    const userId = "0198e5de-1111-7222-8333-444455556666";
    await rememberSessionUser(userId);
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(new TypeError("offline"));

    const auth = useAuthStore();
    await expect(auth.restoreSession()).resolves.toBe(false);
    await expect(auth.restoreSession()).resolves.toBe(false);
    expect(auth.isAuthenticated).toBe(false);
    expect(auth.isOfflineSession).toBe(false);
  });

  it("stays signed out after a rejected session even if the marker cannot be cleared", async () => {
    await rememberSessionUser("0198e5de-1111-7222-8333-444455556666");
    const failure = vi
      .spyOn(offlineCache, "clearRememberedSession")
      .mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));

    const auth = useAuthStore();
    await expect(auth.restoreSession()).resolves.toBe(false);
    expect(failure).toHaveBeenCalledOnce();
    expect(auth.isAuthenticated).toBe(false);
    expect(auth.isOfflineSession).toBe(false);
    expect(auth.userId).toBeNull();
    failure.mockRestore();
  });

  it("keeps the offline session marker when the instance is only failing", async () => {
    const userId = "0198e5de-1111-7222-8333-444455556666";
    await rememberSessionUser(userId);
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("offline"));

    const auth = useAuthStore();
    await expect(auth.restoreSession()).resolves.toBe(false);
    await expect(auth.restoreSession()).resolves.toBe(true);
    expect(auth.isOfflineSession).toBe(true);
    expect(auth.userId).toBe(userId);
  });

  it("sends cookie-authenticated mutations with browser CSRF origin protection", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));

    const auth = useAuthStore();
    auth.isAuthenticated = true;
    await auth.logout();

    expect(fetch).toHaveBeenCalledWith("/auth/logout", {
      credentials: "include",
      headers: { Origin: "https://synapse.local" },
      method: "POST",
    });
    expect(auth.isAuthenticated).toBe(false);
  });

  it("still signs out of the server when local session cleanup fails", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));
    const failure = vi
      .spyOn(offlineCache, "clearRememberedSession")
      .mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    const auth = useAuthStore();
    auth.isAuthenticated = true;
    auth.userId = "0198e5de-1111-7222-8333-444455556666";

    await expect(auth.logout()).rejects.toThrow("Local sign-out incomplete");

    expect(fetch).toHaveBeenCalledWith("/auth/logout", expect.anything());
    expect(auth.isAuthenticated).toBe(false);
    failure.mockRestore();
  });

  it("treats a logout answered with 401 as already signed out", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 401 }));
    const auth = useAuthStore();
    auth.isAuthenticated = true;

    await expect(auth.logout()).resolves.toBeUndefined();
    expect(auth.isAuthenticated).toBe(false);
  });

  it("reports both failures when cleanup and the server logout fail", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("offline"));
    const failure = vi
      .spyOn(offlineCache, "clearUserUnlockMaterial")
      .mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    const auth = useAuthStore();
    auth.isAuthenticated = true;
    auth.userId = "0198e5de-1111-7222-8333-444455556666";

    const error = await auth.logout().catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(LogoutIncompleteError);
    expect(error).toMatchObject({ local: true, server: true });
    failure.mockRestore();
  });

  it("treats the native bridge failing to forget its session as a local failure", async () => {
    vi.mocked(fetch).mockRejectedValue(
      "unable to forget the remembered session",
    );
    const auth = useAuthStore();
    auth.isAuthenticated = true;

    const error = await auth.logout().catch((reason: unknown) => reason);

    expect(error).toMatchObject({ local: true, server: false });
  });

  it("treats a native double failure as both local and server", async () => {
    vi.mocked(fetch).mockRejectedValue(
      "unable to forget the remembered session or confirm the logout",
    );
    const auth = useAuthStore();
    auth.isAuthenticated = true;

    const error = await auth.logout().catch((reason: unknown) => reason);

    expect(error).toMatchObject({ local: true, server: true });
  });

  it("removes decrypted notes from memory even when server logout fails", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 500 }));
    const auth = useAuthStore();
    const vault = useVaultStore();
    auth.isAuthenticated = true;
    auth.userId = "0198e5de-1111-7222-8333-444455556666";
    vault.unlock(new Uint8Array(32), "0198e5de-1111-7222-8333-444455556666");
    vault.notes.set("private.md", { content: "# Private", revision: 0 });

    await expect(auth.logout()).rejects.toThrow("Logout failed");

    expect(auth.isAuthenticated).toBe(false);
    expect(vault.isUnlocked).toBe(false);
    expect(vault.notes.size).toBe(0);
  });

  it("registers and waits for email activation before authenticating", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ user_id: "0198e5de-1111-7222-8333-444455556666" }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        ),
      );

    const auth = useAuthStore();
    await auth.register({
      email: "new@example.test",
      invitationToken: "invite-token",
      password: "a secure password",
    });

    expect(fetch).toHaveBeenNthCalledWith(1, "/auth/signup", {
      body: JSON.stringify({
        email: "new@example.test",
        password: "a secure password",
        invitation_token: "invite-token",
      }),
      credentials: "include",
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(auth.isAuthenticated).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("registers without an invitation token when public signup is enabled", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ user_id: "0198e5de-1111-7222-8333-444455556666" }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        ),
      );

    const auth = useAuthStore();
    await auth.register({
      email: "public@example.test",
      password: "a secure password",
    });

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "/auth/signup",
      expect.objectContaining({
        body: JSON.stringify({
          email: "public@example.test",
          password: "a secure password",
        }),
      }),
    );
  });

  it("reads whether public signup is enabled", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ public_signup: true }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );

    const auth = useAuthStore();
    await expect(auth.fetchPublicSignup()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("/auth/signup", {
      credentials: "include",
    });
  });

  it("treats an unreachable signup status as closed", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("offline"));

    const auth = useAuthStore();
    await expect(auth.fetchPublicSignup()).resolves.toBe(false);
  });

  it("restores an offline session hint when the network is unavailable", async () => {
    await rememberSessionUser("0198e5de-1111-7222-8333-444455556666");
    vi.mocked(fetch).mockRejectedValue(new TypeError("offline"));

    const auth = useAuthStore();
    await expect(auth.restoreSession()).resolves.toBe(true);
    expect(auth.isAuthenticated).toBe(true);
    expect(auth.isOfflineSession).toBe(true);
    expect(auth.userId).toBe("0198e5de-1111-7222-8333-444455556666");
  });

  it("changes the account password with CSRF origin and without persisting secrets", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));
    const auth = useAuthStore();
    auth.isAuthenticated = true;

    await auth.changePassword("a secure password", "replacement password");

    expect(fetch).toHaveBeenCalledWith("/auth/password", {
      body: JSON.stringify({
        current_password: "a secure password",
        new_password: "replacement password",
      }),
      credentials: "include",
      headers: {
        Origin: "https://synapse.local",
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(localStorage.length).toBe(0);
  });

  it("lists sessions without exposing token material", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          email: "alice@example.test",
          sessions: [
            {
              created_at: "2026-08-17 10:00:00+00",
              current: true,
              id: "0198e5de-aaaa-7bbb-8ccc-ddddeeeefff1",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
    );
    const auth = useAuthStore();
    const listed = await auth.listSessions();

    expect(listed.email).toBe("alice@example.test");
    expect(listed.sessions).toEqual([
      {
        createdAt: "2026-08-17 10:00:00+00",
        current: true,
        id: "0198e5de-aaaa-7bbb-8ccc-ddddeeeefff1",
      },
    ]);
    expect(auth.email).toBe("alice@example.test");
    expect(JSON.stringify(listed)).not.toContain("token_hash");
  });

  it("deletes the account then purges local ciphertext", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));
    const auth = useAuthStore();
    auth.isAuthenticated = true;
    auth.userId = "0198e5de-1111-7222-8333-444455556666";

    await auth.deleteAccount("a secure password");

    expect(fetch).toHaveBeenCalledWith("/auth/account/delete", {
      body: JSON.stringify({ password: "a secure password" }),
      credentials: "include",
      headers: {
        Origin: "https://synapse.local",
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(auth.isAuthenticated).toBe(false);
    expect(auth.userId).toBeNull();
  });
});
