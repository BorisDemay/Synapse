import { invoke } from "@tauri-apps/api/core";

export type SynapseRequest =
  | { kind: "session" }
  | { kind: "public-signup" }
  | { kind: "storage-health" }
  | { body: Record<string, unknown>; kind: "signup" }
  | { body: Record<string, unknown>; kind: "login" }
  | { kind: "logout" }
  | { body: Record<string, unknown>; kind: "change-password" }
  | { kind: "sessions" }
  | { kind: "revoke-other-sessions" }
  | { kind: "revoke-session"; sessionId: string }
  | { body: Record<string, unknown>; kind: "delete-account" }
  | { kind: "list-vaults" }
  | { kind: "create-vault" }
  | { kind: "get-envelope"; vaultId: string }
  | { body: Record<string, unknown>; kind: "put-envelope"; vaultId: string }
  | { kind: "pull"; query: string; vaultId: string }
  | { body: Record<string, unknown>; kind: "push"; vaultId: string };

interface SynapseResponse {
  body?: unknown;
  status: number;
}

/** The WebView's own fetch, captured when the bridge is installed. */
let nativeFetch: typeof fetch | undefined;
const INSTANCE_URL_KEY = "synapse-instance-url";
let installed = false;
let instanceReady: Promise<void> | undefined;
let developmentInstanceUrl: string | undefined;
let activeInstanceUrl: string | undefined;
let defaultInstanceUrl: string | null | undefined;
let failClosed = false;

/** Same-origin folders that hold the bundled app assets (Vite, Vditor). */
const ASSET_FOLDERS = ["/assets/", "/vendor/"];

function refuse(): never {
  throw new TypeError("request not allowed by the native bridge");
}

function ensureInstance(): Promise<void> {
  const url =
    developmentInstanceUrl ??
    localStorage.getItem(INSTANCE_URL_KEY) ??
    (defaultInstanceUrl === null
      ? null
      : (defaultInstanceUrl ??
        import.meta.env.VITE_SYNAPSE_INSTANCE_URL ??
        "http://127.0.0.1:3000"));
  if (url === null) {
    return Promise.reject(new TypeError("instance url is not configured"));
  }
  if (!instanceReady || activeInstanceUrl !== url) {
    activeInstanceUrl = url;
    instanceReady = invoke("set_instance_url", { url }).then(
      () => undefined,
      (error) => {
        instanceReady = undefined;
        throw error;
      },
    );
  }
  return instanceReady;
}

function pathFrom(input: RequestInfo | URL): URL | null {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  try {
    const url = new URL(raw, window.location.origin);
    return url.origin === window.location.origin ? url : null;
  } catch {
    return null;
  }
}

async function bodyFrom(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<string> {
  if (init?.body !== undefined) {
    return new Request("https://synapse.invalid", {
      body: init.body,
      method: "POST",
    }).text();
  }
  if (input instanceof Request) {
    return input.clone().text();
  }
  return "";
}

function jsonBody(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body || "{}");
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function mapRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<SynapseRequest | null> {
  const url = pathFrom(input);
  if (!url) {
    return null;
  }
  const method =
    init?.method ?? (input instanceof Request ? input.method : "GET");
  const body = await bodyFrom(input, init);
  const json = jsonBody(body);
  const match = url.pathname.match(
    /^\/v1\/vaults\/([^/]+)(?:\/(envelope|operations))?$/u,
  );
  if (url.pathname === "/v1/session" && method === "GET")
    return { kind: "session" };
  if (url.pathname === "/auth/signup" && method === "GET")
    return { kind: "public-signup" };
  if (url.pathname === "/health/storage" && method === "GET")
    return { kind: "storage-health" };
  if (url.pathname === "/auth/signup" && method === "POST" && json)
    return { body: json, kind: "signup" };
  if (url.pathname === "/auth/login" && method === "POST" && json)
    return { body: json, kind: "login" };
  if (url.pathname === "/auth/logout" && method === "POST")
    return { kind: "logout" };
  if (url.pathname === "/auth/password" && method === "POST" && json)
    return { body: json, kind: "change-password" };
  if (url.pathname === "/auth/sessions" && method === "GET")
    return { kind: "sessions" };
  if (url.pathname === "/auth/sessions/revoke-others" && method === "POST")
    return { kind: "revoke-other-sessions" };
  const revoke = url.pathname.match(/^\/auth\/sessions\/([^/]+)\/revoke$/u);
  if (revoke && method === "POST")
    return { kind: "revoke-session", sessionId: revoke[1] };
  if (url.pathname === "/auth/account/delete" && method === "POST" && json)
    return { body: json, kind: "delete-account" };
  if (url.pathname === "/v1/vaults" && method === "GET")
    return { kind: "list-vaults" };
  if (url.pathname === "/vaults" && method === "POST")
    return { kind: "create-vault" };
  if (match?.[2] === "envelope" && method === "GET")
    return { kind: "get-envelope", vaultId: match[1] };
  if (match?.[2] === "envelope" && method === "PUT" && json)
    return { body: json, kind: "put-envelope", vaultId: match[1] };
  if (match?.[2] === "operations" && method === "GET")
    return { kind: "pull", query: url.search, vaultId: match[1] };
  if (match?.[2] === "operations" && method === "POST" && json)
    return { body: json, kind: "push", vaultId: match[1] };
  return null;
}

function responseFrom(result: SynapseResponse): Response {
  if (result.body === undefined) {
    return new Response(null, { status: result.status });
  }
  return new Response(JSON.stringify(result.body), {
    headers: { "content-type": "application/json" },
    status: result.status,
  });
}

/**
 * The absolute URL of a call to Tauri's own IPC channel (custom protocol,
 * never a network request), resolved like the WebView would, or `null`.
 */
function tauriIpcUrl(input: RequestInfo | URL): URL | null {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  try {
    const url = new URL(raw, document.baseURI);
    // With useHttpsScheme the runtime serves IPC on this origin only.
    return url.origin === "https://ipc.localhost" ? url : null;
  } catch {
    return null;
  }
}

/**
 * The absolute URL of a GET or HEAD of a bundled asset of the app itself, or
 * `null`. It is resolved once, against the document base like the WebView's
 * `fetch`, and that same URL is what gets fetched.
 */
function appAssetUrl(input: RequestInfo | URL, init?: RequestInit): URL | null {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const method = (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  let url: URL;
  try {
    url = new URL(raw, document.baseURI);
  } catch {
    return null;
  }
  return url.origin === window.location.origin &&
    (method === "GET" || method === "HEAD") &&
    ASSET_FOLDERS.some((folder) => url.pathname.startsWith(folder))
    ? url
    : null;
}

export interface FetchBridgeOptions {
  /** Development instance; overrides the remembered URL. */
  instanceUrl?: string;
  /**
   * Instance used before the user enters one. `undefined` keeps the desktop
   * default (build variable, then the local API); `null` means none at all.
   */
  defaultInstanceUrl?: string | null;
  /**
   * Refuse everything but the mapped Synapse routes and GET or HEAD of the
   * app's own assets, instead of passing it to the WebView's own `fetch`
   * (mobile shell, ADR 0027).
   */
  failClosed?: boolean;
}

export function installDesktopFetchBridge(
  options: FetchBridgeOptions = {},
): void {
  if (installed) return;
  installed = true;
  nativeFetch = globalThis.fetch.bind(globalThis);
  developmentInstanceUrl = options.instanceUrl;
  defaultInstanceUrl = options.defaultInstanceUrl;
  failClosed = options.failClosed ?? false;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = await mapRequest(input, init);
    const webviewFetch = nativeFetch as typeof fetch;
    if (!request) {
      if (!failClosed) return webviewFetch(input, init);
      const ipc = tauriIpcUrl(input);
      if (ipc) {
        return webviewFetch(input instanceof Request ? input : ipc.href, init);
      }
      const asset = appAssetUrl(input, init);
      if (!asset) refuse();
      return webviewFetch(input instanceof Request ? input : asset.href, init);
    }
    await ensureInstance();
    return responseFrom(
      await invoke<SynapseResponse>("synapse_request", { request }),
    );
  };
}

/**
 * Makes the next request configure the native instance again from the
 * remembered URL, after something else pointed the native side elsewhere.
 */
export function forgetConfiguredInstance(): void {
  instanceReady = undefined;
  activeInstanceUrl = undefined;
}

/** Test-only reset; production installs the bridge once during bootstrap. */
export function resetDesktopFetchBridgeForTests(): void {
  if (nativeFetch) globalThis.fetch = nativeFetch;
  nativeFetch = undefined;
  installed = false;
  instanceReady = undefined;
  developmentInstanceUrl = undefined;
  activeInstanceUrl = undefined;
  defaultInstanceUrl = undefined;
  failClosed = false;
}
