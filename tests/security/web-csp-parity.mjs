import { readFile } from "node:fs/promises";
import { join } from "node:path";

const expectedConnectSrc = new Set([
  "'self'",
  "https://api.openai.com",
  "https://auth.openai.com",
  "https://chatgpt.com",
]);
const prohibitedConnectSrc = new Set(["https:", "ws:", "wss:"]);

function connectSrcTokens(policy, source) {
  const directive = policy.match(/(?:^|;)\s*connect-src\s+([^;]+)/u)?.[1];
  if (!directive) throw new Error(`${source} connect-src is missing`);

  const tokens = new Set(directive.trim().split(/\s+/u));
  for (const value of prohibitedConnectSrc) {
    if (tokens.has(value)) {
      throw new Error(`${source} connect-src contains a generic scheme`);
    }
  }
  if (
    tokens.size !== expectedConnectSrc.size ||
    [...expectedConnectSrc].some((value) => !tokens.has(value))
  ) {
    throw new Error(`${source} connect-src does not match the Codex allowlist`);
  }

  return [...tokens].sort().join(" ");
}

function extractPolicies(source, expression, sourceName) {
  const policies = [...source.matchAll(expression)].map((match) => match[1]);
  if (policies.length === 0) {
    throw new Error(`${sourceName} Content-Security-Policy is missing`);
  }
  return policies;
}

export async function verifyWebCspParity({ root }) {
  const [indexHtml, nginx, caddy] = await Promise.all([
    readFile(join(root, "apps/web/index.html"), "utf8"),
    readFile(join(root, "apps/web/nginx.conf"), "utf8"),
    readFile(join(root, "infra/caddy/Caddyfile"), "utf8"),
  ]);
  const observed = [
    ...extractPolicies(
      indexHtml,
      /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/gu,
      "meta",
    ).map((policy) => connectSrcTokens(policy, "meta")),
    ...extractPolicies(
      nginx,
      /add_header\s+Content-Security-Policy\s+"([^"]+)"/gu,
      "nginx",
    ).map((policy) => connectSrcTokens(policy, "nginx")),
    ...extractPolicies(
      caddy,
      /Content-Security-Policy\s+"([^"]+)"/gu,
      "caddy",
    ).map((policy) => connectSrcTokens(policy, "caddy")),
  ];

  if (new Set(observed).size !== 1) {
    throw new Error("web CSP connect-src values diverge");
  }
}
