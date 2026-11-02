import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { verifyWebCspParity } from "./web-csp-parity.mjs";

const repositoryRoot = join(import.meta.dirname, "../..");

test("accepts the delivered web CSP Codex allowlist", async () => {
  await verifyWebCspParity({ root: repositoryRoot });
});

test("rejects a copied CSP source that restores a generic HTTPS scheme", async () => {
  const root = await mkdtemp(join(tmpdir(), "synapse-web-csp-"));

  try {
    await Promise.all([
      mkdir(join(root, "apps/web"), { recursive: true }),
      mkdir(join(root, "infra/caddy"), { recursive: true }),
    ]);
    await Promise.all([
      cp(
        join(repositoryRoot, "apps/web/index.html"),
        join(root, "apps/web/index.html"),
      ),
      cp(
        join(repositoryRoot, "apps/web/nginx.conf"),
        join(root, "apps/web/nginx.conf"),
      ),
      cp(
        join(repositoryRoot, "infra/caddy/Caddyfile"),
        join(root, "infra/caddy/Caddyfile"),
      ),
    ]);
    const nginxPath = join(root, "apps/web/nginx.conf");
    const nginx = await readFile(nginxPath, "utf8");
    await writeFile(nginxPath, nginx.replace("https://chatgpt.com", "https:"));

    await assert.rejects(verifyWebCspParity({ root }), /nginx connect-src/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
