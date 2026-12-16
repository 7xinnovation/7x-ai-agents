import { config } from "dotenv";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Load secrets from the repo-root .env so all workspaces share one file.
const here = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(here, "../../.env") });

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // One id per build, baked into both the page and /api/version, so a tab left
  // open across a deploy can tell it is behind and offer "Refresh".
  env: { DIALOG_BUILD: process.env.GITHUB_SHA || String(Date.now()) },
  // Workspaces are consumed as TS source; let Next transpile them.
  transpilePackages: ["@dialog/config", "@dialog/core", "@dialog/db"],
  // `ws` (used server-side for the gpt-realtime voice WebSocket) must NOT be
  // bundled by webpack — bundling breaks its native frame-masking helper
  // ("bufferUtil.mask is not a function"). Require it from node_modules instead.
  serverExternalPackages: ["ws"],
  // The embed app is loaded inside a cross-origin iframe on customer sites.
  // Per-agent frame-ancestors are set in middleware from each agent's
  // allowedOrigins; the loader is served cross-origin.
  // The short door to Mira: agent.7x.ae/mira opens the Emirates Post PO Box
  // service. A temporary redirect, so the door can point elsewhere (the
  // master agent, one day) without browsers having cached a permanent one.
  // The query string travels with it (?locale=ar still works).
  async redirects() {
    return [{ source: "/mira", destination: "/embed/nxn-dialog", permanent: false }];
  },
  async headers() {
    return [
      {
        source: "/dialog.js",
        headers: [{ key: "Access-Control-Allow-Origin", value: "*" }],
      },
    ];
  },
};

export default nextConfig;
