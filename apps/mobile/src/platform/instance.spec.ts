import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import * as offlineDb from "../../../web/src/offline/db";
import { closeOfflineDb, openOfflineDb } from "../../../web/src/offline/db";
import { enqueueOperation } from "../../../web/src/offline/queue";
import {
  INSTANCE_URL_KEY,
  InstanceChangeRequiredError,
  PendingOperationsError,
  boundInstanceUrl,
  connectInstance,
  reconcileInstanceBinding,
  switchInstance,
} from "./instance";

const userId = "0198e5de-user-7000-8000-000000000001";
const vaultId = "0198e5de-1111-7222-8333-444455556666";

function operation(id: string) {
  return {
    aad_version: 1 as const,
    base_revision: 0,
    ciphertext: [1, 2, 3],
    ciphertext_hash: "ef".repeat(32),
    nonce: Array.from({ length: 24 }, (_, i) => i),
    note_id: "0198e5de-7777-7888-8999-aaaabbbbcccc",
    operation_id: id,
    protocol_version: 1 as const,
    vault_id: vaultId,
  };
}

describe("instance binding", () => {
  beforeEach(async () => {
    invoke.mockReset();
    invoke.mockResolvedValue("https://notes.example.test");
    localStorage.clear();
    await closeOfflineDb();
    indexedDB.deleteDatabase("synapse-offline-v1");
  });

  it("binds the profile to the first instance it connects to", async () => {
    expect(boundInstanceUrl()).toBeNull();
    await connectInstance(" https://notes.example.test ");

    expect(invoke).toHaveBeenCalledWith("set_instance_url", {
      url: "https://notes.example.test",
    });
    expect(boundInstanceUrl()).toBe("https://notes.example.test");
    await connectInstance("https://notes.example.test/");
  });

  it("refuses to quietly move the profile to another instance", async () => {
    localStorage.setItem(INSTANCE_URL_KEY, "https://notes.example.test");

    await expect(
      connectInstance("https://other.example.test"),
    ).rejects.toBeInstanceOf(InstanceChangeRequiredError);
    expect(invoke).not.toHaveBeenCalled();
    expect(boundInstanceUrl()).toBe("https://notes.example.test");
  });

  it("keeps the binding when localStorage alone was cleared", async () => {
    await connectInstance("https://notes.example.test");
    localStorage.clear();

    await expect(
      connectInstance("https://other.example.test"),
    ).rejects.toBeInstanceOf(InstanceChangeRequiredError);
    await connectInstance("https://notes.example.test");
    expect(boundInstanceUrl()).toBe("https://notes.example.test");
  });

  it("trusts the database binding over an edited localStorage", async () => {
    await connectInstance("https://notes.example.test");
    localStorage.setItem(INSTANCE_URL_KEY, "https://other.example.test");

    await expect(
      connectInstance("https://other.example.test"),
    ).rejects.toBeInstanceOf(InstanceChangeRequiredError);
    await reconcileInstanceBinding();
    expect(boundInstanceUrl()).toBe("https://notes.example.test");
  });

  it("reports an unparsable address as invalid, not as an instance change", async () => {
    await connectInstance("https://notes.example.test");
    await expect(connectInstance("pas une adresse")).rejects.toBe(
      "invalid instance url",
    );
  });

  it("does not bind an instance the native bridge rejects", async () => {
    invoke.mockRejectedValue("instance url must be https");

    await expect(connectInstance("http://notes.example.test")).rejects.toBe(
      "instance url must be https",
    );
    expect(boundInstanceUrl()).toBeNull();
  });

  it("refuses to switch while operations wait to be sent, keeping them", async () => {
    localStorage.setItem(INSTANCE_URL_KEY, "https://notes.example.test");
    await enqueueOperation(userId, operation("unsent"));

    await expect(
      switchInstance("https://other.example.test"),
    ).rejects.toBeInstanceOf(PendingOperationsError);
    expect(invoke).not.toHaveBeenCalled();
    const db = await openOfflineDb();
    expect(await db.getAllKeys("queue")).toEqual(["unsent"]);
    expect(boundInstanceUrl()).toBe("https://notes.example.test");
  });

  it("switches with an empty outbox and deletes the previous local data", async () => {
    localStorage.setItem(INSTANCE_URL_KEY, "https://notes.example.test");
    const db = await openOfflineDb();
    await db.put("meta", { key: "session:x", value: "x" }, "session:x");

    await switchInstance("https://other.example.test");

    expect(invoke).toHaveBeenCalledWith("set_instance_url", {
      url: "https://other.example.test",
    });
    const fresh = await openOfflineDb();
    // Only the new binding remains.
    expect(await fresh.getAll("meta")).toEqual([
      { key: "instance:bound-origin", value: "https://other.example.test" },
    ]);
    expect(boundInstanceUrl()).toBe("https://other.example.test");
  });

  it("points the bridge back at the bound instance when deleting fails", async () => {
    localStorage.setItem(INSTANCE_URL_KEY, "https://notes.example.test");
    const failure = vi
      .spyOn(offlineDb, "deleteOfflineDb")
      .mockRejectedValueOnce(new Error("storage"));
    try {
      await expect(
        switchInstance("https://other.example.test"),
      ).rejects.toThrow("storage");
      expect(invoke).toHaveBeenLastCalledWith("set_instance_url", {
        url: "https://notes.example.test",
      });
      expect(boundInstanceUrl()).toBe("https://notes.example.test");
    } finally {
      failure.mockRestore();
    }
  });

  it("keeps everything when the new instance is rejected", async () => {
    localStorage.setItem(INSTANCE_URL_KEY, "https://notes.example.test");
    const db = await openOfflineDb();
    await db.put("meta", { key: "session:x", value: "x" }, "session:x");
    invoke.mockRejectedValue("instance url must be https");

    await expect(switchInstance("http://other.example.test")).rejects.toBe(
      "instance url must be https",
    );
    const same = await openOfflineDb();
    expect(await same.getAllKeys("meta")).toEqual(["session:x"]);
    expect(boundInstanceUrl()).toBe("https://notes.example.test");
  });
});
