/**
 * Lets a native shell clear passwords and passphrases typed but not yet
 * submitted, for instance when it locks the vault after a long absence
 * (ADR 0027): whoever picks up the phone must not find them in a form.
 */
type SecretInputsReset = () => void;

const handlers = new Set<SecretInputsReset>();

export function onSecretInputsReset(handler: SecretInputsReset): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

export function resetSecretInputs(): void {
  for (const handler of handlers) {
    try {
      handler();
    } catch {
      // One form failing to clear must not stop the others.
    }
  }
}
