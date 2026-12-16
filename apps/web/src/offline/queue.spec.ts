import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearUserOfflineData, resetOfflineDbHandle } from "./cache";
import { closeOfflineDb, deleteOfflineDb, openOfflineDb } from "./db";
import {
  countAllPendingOperations,
  enqueueOperation,
  persistPendingOperation,
  prepareOperation,
  listPendingOperations,
  removeAckedOperation,
} from "./queue";

const userId = "0198e5de-user-7000-8000-000000000001";
const vaultId = "0198e5de-1111-7222-8333-444455556666";

function sampleOp(operationId: string) {
  return {
    aad_version: 1 as const,
    base_revision: 0,
    ciphertext: [1, 2, 3],
    ciphertext_hash: "ef".repeat(32),
    nonce: Array.from({ length: 24 }, (_, i) => i),
    note_id: "0198e5de-7777-7888-8999-aaaabbbbcccc",
    operation_id: operationId,
    protocol_version: 1 as const,
    vault_id: vaultId,
  };
}

describe("offline queue", () => {
  beforeEach(async () => {
    // Close, not just forget, the shared connection: an open one would block
    // deleting the database.
    await closeOfflineDb();
    indexedDB.deleteDatabase("synapse-offline-v1");
    resetOfflineDbHandle();
    await clearUserOfflineData(userId);
  });

  it("counts pending operations of every account and vault", async () => {
    expect(await countAllPendingOperations()).toBe(0);
    await enqueueOperation(userId, sampleOp("first"));
    await enqueueOperation("0198e5de-user-7000-8000-000000000002", {
      ...sampleOp("second"),
      vault_id: "0198e5de-1111-7222-8333-444455556667",
    });
    expect(await countAllPendingOperations()).toBe(2);
  });

  it("does not count operations a newer one replaced", async () => {
    await persistPendingOperation(userId, sampleOp("older"));
    const db = await openOfflineDb();
    const older = await db.get("queue", "older");
    await db.put("queue", { ...older!, supersededBy: "newer" }, "older");
    expect(await countAllPendingOperations()).toBe(0);
  });

  it("waits for another open connection before deleting the database", async () => {
    await enqueueOperation(userId, sampleOp("doomed"));
    const other = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open("synapse-offline-v1");
      request.onsuccess = () => resolve(request.result);
    });
    let deleted = false;
    const blocked = new Promise<void>((resolve) => {
      // The deletion asks every open connection to close first.
      other.onversionchange = () => resolve();
    });
    const deletion = deleteOfflineDb().then(() => {
      deleted = true;
    });
    await blocked;
    // Let the blocked event and any resolution it could wrongly trigger run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deleted).toBe(false);
    other.close();
    await deletion;
    expect(await countAllPendingOperations()).toBe(0);
  });

  it("lets a read during the deletion wait instead of blocking it", async () => {
    await enqueueOperation(userId, sampleOp("doomed"));
    const deletion = deleteOfflineDb();
    const count = countAllPendingOperations();
    await deletion;
    await expect(count).resolves.toBe(0);
  });

  it("deletes the whole offline database", async () => {
    await enqueueOperation(userId, sampleOp("doomed"));
    await deleteOfflineDb();
    expect(await countAllPendingOperations()).toBe(0);
    const db = await openOfflineDb();
    expect(await db.getAllKeys("queue")).toEqual([]);
  });

  it("uses late edit provenance only before the first network attempt", async () => {
    const operation = sampleOp("immutable-provenance");
    await persistPendingOperation(userId, operation);
    let revision = 1;
    const reencrypt = vi.fn((original, base) => ({
      ...original,
      base_revision: base,
      ciphertext: [9, base],
    }));
    const first = await prepareOperation(
      userId,
      operation.operation_id,
      reencrypt,
      () => revision,
    );
    expect(first?.base_revision).toBe(1);
    revision = 2;
    const replay = await prepareOperation(
      userId,
      operation.operation_id,
      reencrypt,
      () => revision,
    );
    expect(replay).toEqual(first);
    expect(reencrypt).toHaveBeenCalledTimes(1);
  });

  it("creates sparse encrypted recovery snapshots on a five-minute cadence", async () => {
    const { listNoteRevisions } = await import("./cache");
    const first = sampleOp("snapshot-first");
    await persistPendingOperation(userId, first);
    const second = { ...sampleOp("snapshot-second"), base_revision: 1 };
    await persistPendingOperation(userId, second);
    expect(
      await listNoteRevisions(userId, vaultId, first.note_id),
    ).toHaveLength(1);
    const third = { ...sampleOp("snapshot-third"), base_revision: 2 };
    vi.setSystemTime(new Date(Date.now() + 5 * 60_000));
    await persistPendingOperation(userId, third);
    expect(
      await listNoteRevisions(userId, vaultId, first.note_id),
    ).toHaveLength(2);
    expect(await listPendingOperations(userId, vaultId)).toHaveLength(3);
    vi.useRealTimers();
  });

  it("expires only unreferenced recovery snapshots after seven days", async () => {
    const { listNoteRevisions } = await import("./cache");
    const first = sampleOp("retention-first");
    const snapshot = await persistPendingOperation(userId, first);
    const db = await (await import("./db")).openOfflineDb();
    const old = await db.get(
      "note_revisions",
      `${userId}:${vaultId}:${first.note_id}:${snapshot}`,
    );
    await db.put(
      "note_revisions",
      {
        ...old!,
        recordedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(),
      },
      `${userId}:${vaultId}:${first.note_id}:${snapshot}`,
    );
    const second = { ...sampleOp("retention-second"), base_revision: 1 };
    await persistPendingOperation(userId, second, [], false, {
      preserveRevisions: [snapshot!],
    });
    const revisions = await listNoteRevisions(userId, vaultId, first.note_id);
    expect(revisions.some((row) => row.revision === snapshot)).toBe(true);

    const expiring = sampleOp("retention-expire");
    expiring.note_id = "expired-note";
    const expiredRevision = await persistPendingOperation(userId, expiring);
    const expiredKey = `${userId}:${vaultId}:expired-note:${expiredRevision}`;
    const expired = await db.get("note_revisions", expiredKey);
    await db.put(
      "note_revisions",
      {
        ...expired!,
        recordedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(),
      },
      expiredKey,
    );
    await persistPendingOperation(userId, {
      ...sampleOp("retention-expire-next"),
      note_id: "expired-note",
      base_revision: 1,
    });
    expect(
      (await listNoteRevisions(userId, vaultId, "expired-note")).some(
        (row) => row.revision === expiredRevision,
      ),
    ).toBe(false);
    expect(await listPendingOperations(userId, vaultId)).toHaveLength(4);
  });

  it("keeps pending encrypted operations until they are acked", async () => {
    const first = sampleOp("0198e5de-aaaa-7bbb-8ccc-ddddeeeefff1");
    const second = sampleOp("0198e5de-aaaa-7bbb-8ccc-ddddeeeefff2");
    second.note_id = "0198e5de-7777-7888-8999-aaaabbbb9999";
    await enqueueOperation(userId, first);
    await enqueueOperation(userId, second);

    expect(await listPendingOperations(userId, vaultId)).toHaveLength(2);
    await removeAckedOperation(userId, first.operation_id);
    const remaining = await listPendingOperations(userId, vaultId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.operation_id).toBe(second.operation_id);
    expect(JSON.stringify(remaining)).not.toContain("# ");
  });

  it("preserves every pending operation for the same note", async () => {
    const first = sampleOp("0198e5de-aaaa-7bbb-8ccc-ddddeeeefff1");
    const second = sampleOp("0198e5de-aaaa-7bbb-8ccc-ddddeeeefff2");
    second.ciphertext = [9, 9, 9];
    await enqueueOperation(userId, first);
    await enqueueOperation(userId, second);
    const pending = await listPendingOperations(userId, vaultId);
    expect(pending).toHaveLength(2);
    expect(pending[1]?.operation_id).toBe(second.operation_id);
    expect(pending[1]?.ciphertext).toEqual([9, 9, 9]);
  });
});

it("aborts the whole local transaction if the outbox write cannot be stored", async () => {
  const { persistPendingOperation } = await import("./queue");
  const { listCachedNotes } = await import("./cache");
  const operation = sampleOp(null as unknown as string);
  await expect(
    persistPendingOperation("atomic-user", operation),
  ).rejects.toThrow();
  expect(await listCachedNotes("atomic-user", vaultId)).toHaveLength(0);
});
