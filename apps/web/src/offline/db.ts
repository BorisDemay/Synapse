import { openDB, type DBSchema, type IDBPDatabase } from "idb";

import type { Conflict, EncryptedPushOperation } from "@synapse/api-client";

export interface CachedNoteRecord {
  ciphertext: number[];
  ciphertextHash: string;
  nonce: number[];
  noteId: string;
  revision: number;
  userId: string;
  vaultId: string;
}

export interface CachedEnvelopeRecord {
  bytes: number[];
  userId: string;
  vaultId: string;
}

export interface TrustedDeviceRecord {
  ciphertext: number[];
  iv: number[];
  userId: string;
  vaultId: string;
  wrappingKey: CryptoKey;
}

export interface CachedAssistantCredentialRecord {
  ciphertext: number[];
  nonce: number[];
  provider: string;
  userId: string;
  vaultId: string;
}

export interface CachedAssistantConversationsRecord {
  ciphertext: number[];
  nonce: number[];
  userId: string;
  vaultId: string;
}

export interface CachedVaultPreferencesRecord {
  ciphertext: number[];
  nonce: number[];
  userId: string;
  vaultId: string;
}

export interface CachedReplicaBaselineRecord {
  ciphertext: number[];
  nonce: number[];
  userId: string;
  vaultId: string;
}

export type QueuedOperationRecord = EncryptedPushOperation & {
  sequence?: number;
  conflict?: Conflict | true;
  attempted?: boolean;
  rebaseRevision?: number;
  supersededBy?: string;
  userId: string;
};

export interface CachedRevisionRecord {
  baseRevision: number;
  ciphertext: number[];
  nonce: number[];
  noteId: string;
  recordedAt: string;
  revision: number;
  recoverySnapshot?: true;
  userId: string;
  vaultId: string;
}

interface SynapseOfflineSchema extends DBSchema {
  envelopes: {
    key: string;
    value: CachedEnvelopeRecord;
  };
  meta: {
    key: string;
    value: { key: string; value: string | number | null };
  };
  notes: {
    key: string;
    value: CachedNoteRecord;
  };
  note_revisions: {
    key: string;
    value: CachedRevisionRecord;
  };
  replica_baselines: {
    key: string;
    value: CachedReplicaBaselineRecord;
  };
  queue: {
    key: string;
    value: QueuedOperationRecord;
  };
  trusted_devices: {
    key: string;
    value: TrustedDeviceRecord;
  };
  ai_credentials: {
    key: string;
    value: CachedAssistantCredentialRecord;
  };
  ai_conversations: {
    key: string;
    value: CachedAssistantConversationsRecord;
  };
  vault_preferences: {
    key: string;
    value: CachedVaultPreferencesRecord;
  };
}

const DB_NAME = "synapse-offline-v1";
const DB_VERSION = 8;

let dbPromise: Promise<IDBPDatabase<SynapseOfflineSchema>> | undefined;

export function noteKey(
  userId: string,
  vaultId: string,
  noteId: string,
): string {
  return `${userId}:${vaultId}:${noteId}`;
}

export function envelopeKey(userId: string, vaultId: string): string {
  return `${userId}:${vaultId}`;
}

export function trustedDeviceKey(userId: string, vaultId: string): string {
  return `${userId}:${vaultId}`;
}

export function assistantCredentialKey(
  userId: string,
  vaultId: string,
): string {
  return `${userId}:${vaultId}:codex`;
}

export function assistantConversationsKey(
  userId: string,
  vaultId: string,
): string {
  return `${userId}:${vaultId}:codex-conversations`;
}

export function vaultPreferencesKey(userId: string, vaultId: string): string {
  return `${userId}:${vaultId}:preferences`;
}

export function replicaBaselineKey(
  userId: string,
  vaultId: string,
  replicaId: string,
): string {
  return `${userId}:${vaultId}:replica:${replicaId}`;
}

export function revisionKey(
  userId: string,
  vaultId: string,
  noteId: string,
  revision: number,
): string {
  return `${userId}:${vaultId}:${noteId}:${revision}`;
}

export function metaKey(
  userId: string,
  name: "session-user" | "cursor" | "head",
  vaultId?: string,
): string {
  if (name === "session-user") {
    return `session:${userId}`;
  }
  return `${userId}:${vaultId}:${name}`;
}

/** Set while `deleteOfflineDb` runs; openers wait for it. */
let deletion: Promise<void> | undefined;

export function openOfflineDb(): Promise<IDBPDatabase<SynapseOfflineSchema>> {
  // No connection may open while the database is being deleted: it would
  // block the deletion.
  if (deletion) return deletion.then(() => openOfflineDb());
  if (!dbPromise) {
    dbPromise = openDB<SynapseOfflineSchema>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 3 && db.objectStoreNames.contains("trusted_devices")) {
          db.deleteObjectStore("trusted_devices");
        }
        for (const store of [
          "notes",
          "envelopes",
          "meta",
          "queue",
          "trusted_devices",
          "ai_credentials",
          "ai_conversations",
          "vault_preferences",
          "note_revisions",
          "replica_baselines",
        ] as const) {
          if (!db.objectStoreNames.contains(store)) {
            db.createObjectStore(store);
          }
        }
      },
    });
  }
  return dbPromise;
}

/** Test helper: drop the shared promise so fake-indexeddb resets cleanly. */
export function resetOfflineDbHandle(): void {
  dbPromise = undefined;
}

/** Test helper: close the shared connection before deleting or downgrading it. */
export async function closeOfflineDb(): Promise<void> {
  const db = await dbPromise;
  db?.close();
  dbPromise = undefined;
}

/**
 * Deletes this origin's whole offline database. Callers check first that no
 * pending operation would be lost (see `countAllPendingOperations`) and stop
 * writing until this resolves. A deletion blocked by another open connection
 * is not cancelled by IndexedDB: this waits until it really happens.
 */
export async function deleteOfflineDb(): Promise<void> {
  if (deletion) return deletion;
  deletion = (async () => {
    await closeOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  })();
  try {
    await deletion;
  } finally {
    deletion = undefined;
  }
}
