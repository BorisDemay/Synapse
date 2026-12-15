import { reactive, readonly } from "vue";

/**
 * Features a native shell may turn off in the shared client. The web and
 * desktop clients keep every feature; the Android client (ADR 0027) disables
 * plaintext transfer, the assistant and administration, and requires an
 * explicit gesture before the trusted device unlocks the vault.
 */
export interface ClientCapabilities {
  /** Instance administration: users and invitations. */
  administration: boolean;
  /** AI assistant, which calls third-party providers directly. */
  assistant: boolean;
  /** Trusted-device unlock without a user gesture (page load, sign-in). */
  automaticTrustedUnlock: boolean;
  /** Plaintext Markdown or PDF export and Markdown import. */
  plaintextTransfer: boolean;
}

const FULL: ClientCapabilities = {
  administration: true,
  assistant: true,
  automaticTrustedUnlock: true,
  plaintextTransfer: true,
};

const state = reactive<ClientCapabilities>({ ...FULL });

export const clientCapabilities = readonly(state);

/** Called once by a native shell during bootstrap, before mounting the app. */
export function installClientCapabilities(
  next: Partial<ClientCapabilities>,
): void {
  Object.assign(state, next);
}

export function resetClientCapabilitiesForTests(): void {
  Object.assign(state, FULL);
}
