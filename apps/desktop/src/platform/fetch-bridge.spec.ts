import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  installDesktopFetchBridge,
  resetDesktopFetchBridgeForTests,
} from "./fetch-bridge";

describe("desktop Synapse fetch bridge", () => {
  beforeEach(() => {
    invoke.mockReset();
    localStorage.clear();
    resetDesktopFetchBridgeForTests();
    installDesktopFetchBridge();
  });

  it("maps the session endpoint to the allowlisted Tauri command", async () => {
    invoke.mockResolvedValue({ body: { user_id: "user-1" }, status: 200 });

    const response = await fetch("/v1/session", { credentials: "include" });

    expect(invoke).toHaveBeenNthCalledWith(1, "set_instance_url", {
      url: "http://127.0.0.1:3000",
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "synapse_request", {
      request: { kind: "session" },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ user_id: "user-1" });
  });

  it("maps storage health to the allowlisted Tauri command", async () => {
    invoke.mockResolvedValue({
      body: { available_bytes: 1024, pending_operation_count: 1 },
      status: 200,
    });

    const response = await fetch("/health/storage", { credentials: "include" });

    expect(invoke).toHaveBeenLastCalledWith("synapse_request", {
      request: { kind: "storage-health" },
    });
    await expect(response.json()).resolves.toEqual({
      available_bytes: 1024,
      pending_operation_count: 1,
    });
  });

  it("uses the development instance instead of a stale remembered URL", async () => {
    localStorage.setItem("synapse-instance-url", "https://old.example.test");
    invoke.mockResolvedValue({ body: { user_id: "user-1" }, status: 200 });
    resetDesktopFetchBridgeForTests();
    installDesktopFetchBridge({ instanceUrl: "http://127.0.0.1:3000" });

    await fetch("/v1/session");

    expect(invoke).toHaveBeenNthCalledWith(1, "set_instance_url", {
      url: "http://127.0.0.1:3000",
    });
  });

  it("reconfigures the native client after the user changes instance URL", async () => {
    localStorage.setItem("synapse-instance-url", "https://old.example.test");
    invoke.mockResolvedValue({ body: { public_signup: false }, status: 200 });
    resetDesktopFetchBridgeForTests();
    installDesktopFetchBridge();

    await fetch("/auth/signup");
    localStorage.setItem("synapse-instance-url", "https://new.example.test");
    await fetch("/auth/signup");

    expect(invoke).toHaveBeenNthCalledWith(1, "set_instance_url", {
      url: "https://old.example.test",
    });
    expect(invoke).toHaveBeenNthCalledWith(3, "set_instance_url", {
      url: "https://new.example.test",
    });
  });

  it("does not intercept third-party requests", async () => {
    resetDesktopFetchBridgeForTests();
    const webviewFetch = globalThis.fetch;
    const external = vi.fn().mockResolvedValue(new Response("ok"));
    globalThis.fetch = external;
    try {
      installDesktopFetchBridge();

      await fetch("https://api.openai.com/v1/responses");

      expect(invoke).not.toHaveBeenCalled();
      expect(external).toHaveBeenCalledOnce();
    } finally {
      resetDesktopFetchBridgeForTests();
      globalThis.fetch = webviewFetch;
    }
  });

  it("sends JSON payloads as typed command data, never an HTTP request", async () => {
    invoke.mockResolvedValue({ status: 204 });

    await fetch("/auth/login", {
      body: JSON.stringify({ email: "user@example.test", password: "secret" }),
      method: "POST",
    });

    expect(invoke).toHaveBeenLastCalledWith("synapse_request", {
      request: {
        body: { email: "user@example.test", password: "secret" },
        kind: "login",
      },
    });
  });

  it("forwards remember_device through the closed login command", async () => {
    invoke.mockResolvedValue({ status: 204 });

    await fetch("/auth/login", {
      body: JSON.stringify({
        email: "user@example.test",
        password: "secret",
        remember_device: true,
      }),
      method: "POST",
    });

    expect(invoke).toHaveBeenLastCalledWith("synapse_request", {
      request: {
        body: {
          email: "user@example.test",
          password: "secret",
          remember_device: true,
        },
        kind: "login",
      },
    });
  });
});

it("uses the configured build instance only as the initial default", async () => {
  vi.stubEnv("VITE_SYNAPSE_INSTANCE_URL", "http://127.0.0.1:13999");
  localStorage.removeItem("synapse-instance-url");
  installDesktopFetchBridge();
  await fetch("/auth/signup");
  expect(invoke).toHaveBeenCalledWith("set_instance_url", {
    url: "http://127.0.0.1:13999",
  });
  localStorage.setItem("synapse-instance-url", "http://127.0.0.1:13998");
  await fetch("/auth/signup");
  expect(invoke).toHaveBeenCalledWith("set_instance_url", {
    url: "http://127.0.0.1:13998",
  });
  vi.unstubAllEnvs();
});

describe("fail-closed bridge for the mobile shell", () => {
  beforeEach(() => {
    invoke.mockReset();
    localStorage.clear();
    resetDesktopFetchBridgeForTests();
    installDesktopFetchBridge({ defaultInstanceUrl: null, failClosed: true });
  });

  it("refuses third-party requests instead of sending them from the WebView", async () => {
    await expect(fetch("https://api.openai.com/v1/responses")).rejects.toThrow(
      "request not allowed by the native bridge",
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it("refuses every route the closed bridge does not map", async () => {
    for (const path of [
      "/auth/users",
      "/v1/vaults/x/attachments",
      "/admin",
      "/metrics",
      "/health/live",
      "/vaults",
      "/unknown",
      "https://evil.example.test/assets/x.js",
    ]) {
      await expect(fetch(path)).rejects.toThrow(
        "request not allowed by the native bridge",
      );
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("serves the app's own assets through the WebView fetch", async () => {
    resetDesktopFetchBridgeForTests();
    const webviewFetch = globalThis.fetch;
    const assets = vi.fn().mockResolvedValue(new Response("asset"));
    globalThis.fetch = assets;
    try {
      installDesktopFetchBridge({ defaultInstanceUrl: null, failClosed: true });
      await fetch("/vendor/vditor/dist/js/i18n/fr_FR.js");
      await fetch("/assets/app.js");
      await fetch("/vendor/vditor/dist/index.css", { method: "HEAD" });
      expect(assets.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        "/vendor/vditor/dist/js/i18n/fr_FR.js",
        "/assets/app.js",
        "/vendor/vditor/dist/index.css",
      ]);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      resetDesktopFetchBridgeForTests();
      globalThis.fetch = webviewFetch;
    }
  });

  it("checks a relative asset path where the WebView would really fetch it", async () => {
    resetDesktopFetchBridgeForTests();
    const webviewFetch = globalThis.fetch;
    const assets = vi.fn().mockResolvedValue(new Response("asset"));
    globalThis.fetch = assets;
    window.history.pushState({}, "", "/vault/");
    try {
      installDesktopFetchBridge({ defaultInstanceUrl: null, failClosed: true });
      // From /vault/, "assets/app.js" is /vault/assets/app.js: not an asset.
      await expect(fetch("assets/app.js")).rejects.toThrow(
        "request not allowed by the native bridge",
      );
      expect(assets).not.toHaveBeenCalled();
    } finally {
      window.history.pushState({}, "", "/");
      resetDesktopFetchBridgeForTests();
      globalThis.fetch = webviewFetch;
    }
  });

  it("lets Tauri's own IPC channel through", async () => {
    resetDesktopFetchBridgeForTests();
    const webviewFetch = globalThis.fetch;
    const ipc = vi.fn().mockResolvedValue(new Response("{}"));
    globalThis.fetch = ipc;
    try {
      installDesktopFetchBridge({ defaultInstanceUrl: null, failClosed: true });
      await fetch("https://ipc.localhost/plugin%3Aapp%7Cversion", {
        body: "{}",
        method: "POST",
      });
      expect(ipc).toHaveBeenCalledOnce();
      for (const url of [
        "https://ipc.localhost.evil.test/x",
        // Plain HTTP would be a real loopback request, not the IPC protocol.
        "http://ipc.localhost/synapse_request",
        "https://ipc.localhost:8443/x",
      ]) {
        await expect(fetch(url, { method: "POST" })).rejects.toThrow(
          "request not allowed by the native bridge",
        );
      }
      expect(ipc).toHaveBeenCalledOnce();
    } finally {
      resetDesktopFetchBridgeForTests();
      globalThis.fetch = webviewFetch;
    }
  });

  it("refuses writes even to asset folders", async () => {
    await expect(
      fetch("/assets/app.js", { body: "{}", method: "POST" }),
    ).rejects.toThrow("request not allowed by the native bridge");
  });

  it("ignores the build instance variable when no default is allowed", async () => {
    vi.stubEnv("VITE_SYNAPSE_INSTANCE_URL", "http://127.0.0.1:13999");
    try {
      await expect(fetch("/v1/session")).rejects.toThrow(
        "instance url is not configured",
      );
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("has no instance until the user enters one", async () => {
    await expect(fetch("/v1/session")).rejects.toThrow(
      "instance url is not configured",
    );
    expect(invoke).not.toHaveBeenCalled();

    localStorage.setItem("synapse-instance-url", "https://notes.example.test");
    invoke.mockResolvedValue({ body: { user_id: "user-1" }, status: 200 });
    await fetch("/v1/session");
    expect(invoke).toHaveBeenNthCalledWith(1, "set_instance_url", {
      url: "https://notes.example.test",
    });
  });
});
