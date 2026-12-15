import { afterEach, describe, expect, it } from "vitest";

import {
  clientCapabilities,
  installClientCapabilities,
  resetClientCapabilitiesForTests,
} from "./capabilities";

describe("client capabilities", () => {
  afterEach(() => resetClientCapabilitiesForTests());

  it("offers every feature by default, as the web and desktop clients do", () => {
    expect({ ...clientCapabilities }).toEqual({
      administration: true,
      assistant: true,
      automaticTrustedUnlock: true,
      plaintextTransfer: true,
    });
  });

  it("lets a native shell turn features off", () => {
    installClientCapabilities({ assistant: false, plaintextTransfer: false });
    expect(clientCapabilities.assistant).toBe(false);
    expect(clientCapabilities.plaintextTransfer).toBe(false);
    expect(clientCapabilities.administration).toBe(true);
  });
});
