import { invoke } from "@tauri-apps/api/core";

import { forgetConfiguredInstance } from "../../../desktop/src/platform/fetch-bridge";

import { deleteOfflineDb, openOfflineDb } from "../../../web/src/offline/db";
import { countAllPendingOperations } from "../../../web/src/offline/queue";

/** Shared with the fetch bridge, which reads the instance from here. */
export const INSTANCE_URL_KEY = "synapse-instance-url";

/** The profile is bound to another instance (ADR 0027). */
export class InstanceChangeRequiredError extends Error {
  constructor() {
    super("this device is bound to another instance");
    this.name = "InstanceChangeRequiredError";
  }
}

/** Unsent operations would be lost by switching instance. */
export class PendingOperationsError extends Error {
  constructor() {
    super("pending operations must be sent first");
    this.name = "PendingOperationsError";
  }
}

/** Copy of the binding inside the offline database it protects. */
const BOUND_ORIGIN_META = "instance:bound-origin";

export function boundInstanceUrl(): string | null {
  return localStorage.getItem(INSTANCE_URL_KEY);
}

async function storedBoundOrigin(): Promise<string | null> {
  const db = await openOfflineDb();
  const row = await db.get("meta", BOUND_ORIGIN_META);
  return typeof row?.value === "string" ? row.value : null;
}

async function storeBinding(url: string): Promise<void> {
  const db = await openOfflineDb();
  const value = origin(url);
  await db.put("meta", { key: BOUND_ORIGIN_META, value }, BOUND_ORIGIN_META);
  localStorage.setItem(INSTANCE_URL_KEY, url);
}

function origin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Makes localStorage, which the fetch bridge reads, mirror the binding kept
 * in the offline database. Called at startup before any request: a stale or
 * edited localStorage never sends a request to another instance.
 */
export async function reconcileInstanceBinding(): Promise<void> {
  const stored = await storedBoundOrigin();
  if (stored !== null && origin(boundInstanceUrl() ?? "") !== stored) {
    localStorage.setItem(INSTANCE_URL_KEY, stored);
  }
}

/**
 * Points the native bridge at `url`, which Rust validates (HTTPS only in
 * release). The first instance binds this device's local profile; another
 * origin requires `switchInstance`.
 */
export async function connectInstance(url: string): Promise<void> {
  const next = url.trim();
  // Not an instance change: an address that does not parse is just invalid.
  if (origin(next) === null) throw "invalid instance url";
  // The database holding the profile's data is the authority on its binding;
  // localStorage only mirrors it for the fetch bridge.
  const boundOrigin =
    (await storedBoundOrigin()) ?? origin(boundInstanceUrl() ?? "");
  if (boundOrigin !== null && boundOrigin !== origin(next)) {
    throw new InstanceChangeRequiredError();
  }
  await invoke("set_instance_url", { url: next });
  await storeBinding(next);
}

/**
 * Rebinds the profile to another instance. Refused while operations are
 * waiting to be sent; otherwise the local encrypted cache of the previous
 * instance is deleted, so nothing of it can reach the new one.
 */
export async function switchInstance(url: string): Promise<void> {
  if ((await countAllPendingOperations()) > 0) {
    throw new PendingOperationsError();
  }
  const next = url.trim();
  const previous = boundInstanceUrl();
  // Validate the new URL before deleting anything.
  await invoke("set_instance_url", { url: next });
  try {
    await deleteOfflineDb();
  } catch (cause) {
    // Keep the native side on the instance the profile is still bound to;
    // if that fails too, the fetch bridge configures it again before its
    // next request.
    if (previous !== null) {
      await invoke("set_instance_url", { url: previous }).catch(
        () => undefined,
      );
    }
    forgetConfiguredInstance();
    throw cause;
  }
  await storeBinding(next);
}
