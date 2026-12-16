import { describe, expect, it } from "vitest";

import { onDraftFlushRequested, requestDraftFlush } from "./draft-flush";

describe("draft flush requests", () => {
  it("waits for every registered editor and reports a failed save", async () => {
    const saved: string[] = [];
    const offA = onDraftFlushRequested(async () => {
      saved.push("a");
      return true;
    });
    const offB = onDraftFlushRequested(async () => false);

    await expect(requestDraftFlush()).resolves.toBe(false);
    expect(saved).toEqual(["a"]);

    offB();
    await expect(requestDraftFlush()).resolves.toBe(true);
    offA();
    await expect(requestDraftFlush()).resolves.toBe(true);
  });

  it("still asks the other editors when one throws synchronously", async () => {
    const saved: string[] = [];
    const offA = onDraftFlushRequested(() => {
      throw new Error("broken editor");
    });
    const offB = onDraftFlushRequested(async () => {
      saved.push("b");
      return true;
    });

    await expect(requestDraftFlush()).resolves.toBe(false);
    expect(saved).toEqual(["b"]);
    offA();
    offB();
  });
});
