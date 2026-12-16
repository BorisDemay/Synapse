/**
 * Lets a native shell hold synchronization, for instance while the app is in
 * the background or until it has decided to lock the vault on return
 * (ADR 0027). Every synchronization, whatever woke it (timer, `online`,
 * `focus`, the vault view), asks the gate first; the gate may lock the vault.
 */
type SyncGate = () => boolean;

let gate: SyncGate | undefined;

export function setSyncGate(next?: SyncGate): void {
  gate = next;
}

export function syncAllowed(): boolean {
  return gate ? gate() : true;
}
