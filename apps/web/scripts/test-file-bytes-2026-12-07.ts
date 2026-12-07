/**
 * 7 Dec 2026 prod: Guest/Renewal/Details carried authorised agents' ID photos
 * as base64; the renewal handler re-serialised the whole response for the
 * model and the prompt reached 2,099,214 tokens. File bytes are now stripped
 * where a response is read, and the orchestrator caps any tool result.
 *   npx tsx scripts/test-file-bytes-2026-12-07.ts
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { withoutFileBytes } from "../lib/fileBytes";
import { executeOperation, type EnvSpec } from "../lib/integrations";
import { boundedToolResult, MAX_TOOL_RESULT_CHARS } from "../../../packages/core/src/ai/orchestrator";

let ok = 0, bad = 0;
const check = (name: string, cond: boolean) => { if (cond) { ok++; console.log("  ok  ", name); } else { bad++; console.log("  FAIL", name); } };

// The shape Emirates Post returned on prod (values synthetic): an upgrade on
// offer, and an authorised agent with a 3 MB ID photo.
const photo = "/9j/4AAQSkZJRgABAQAAAQABAAD/" + "A".repeat(3_000_000);
const payload = {
  payload: { poBoxRenewalDetails: {
    poBoxDetails: { boxNumber: "12345", emirate: "DXB", boxStatus: "Rented" },
    poBoxSubscriptionDetails: {
      bundle: "IN", bundleDesc: "MyBox", currentExpiryDate: "2027-12-06T00:00:00",
      currentBundle: { bundleId: "IN", bundleName: "MyBox", yearlyPrice: "300" },
      listPossibleBundles: [{ bundleId: "MYHOME3", bundleName: "MyHome", yearlyPrice: "695", isUpgrade: true }],
    },
    boxAgentDetail: [{ agentId: 1, attachments: [
      { attachmentName: "Screenshot_1.jpg", attachment: photo },
      { attachmentName: "eid-back.png", attachment: "data:image/png;base64," + "B".repeat(400_000) },
    ] }],
  } },
};
const body = JSON.stringify(payload);

console.log("The stripper");
const s = withoutFileBytes(body);
check("both files are taken out", s.omitted === 2);
check("3.4 MB in, under 2 KB out", body.length > 3_000_000 && s.text.length < 2000);
check("the file names stay, so an ID on file can still be said", /Screenshot_1\.jpg/.test(s.text) && /eid-back\.png/.test(s.text));
check("each file becomes a note with its size", /\[file omitted, about 2197 KB\]/.test(s.text));
check("still valid JSON with the prices intact", JSON.parse(s.text).payload.poBoxRenewalDetails.poBoxSubscriptionDetails.listPossibleBundles[0].yearlyPrice === "695");
check("a description of 1,200 letters with spaces is not a file", withoutFileBytes(JSON.stringify({ d: "word ".repeat(240) })).omitted === 0);
check("a response with no file is returned untouched", withoutFileBytes(JSON.stringify({ a: 1, b: "x".repeat(50) })).text === JSON.stringify({ a: 1, b: "x".repeat(50) }));
check("text that is not JSON is returned untouched", withoutFileBytes("A".repeat(5000)).text === "A".repeat(5000));

console.log("\nThe real call path (executeOperation against a local server)");
const server = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(body); });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;
const spec = { specUrl: "", baseUrl: `http://127.0.0.1:${port}`, authType: "none", authValue: null, authHeader: null } as unknown as EnvSpec;
const op = { toolName: "x__get_api_Guest_Renewal_Details", method: "GET", path: "/api/Guest/Renewal/Details", summary: "", inputSchema: { type: "object", properties: {}, required: [] }, params: [{ name: "BoxNumber", in: "query" }], hasBody: false, requiresAuth: false } as any;
const r = await executeOperation(spec, op, { BoxNumber: "12345" });
server.close();
check("the call succeeds", !r.isError && /^HTTP 200/.test(r.result));
check("raw (what the renewal handler re-serialises for the model) carries no file bytes", !!r.raw && r.raw.length < 2000 && !/AAAAAAAAAA/.test(r.raw));
check("raw still parses, with the upgrade the handler needs", JSON.parse(r.raw!).payload.poBoxRenewalDetails.poBoxSubscriptionDetails.listPossibleBundles.length === 1);

console.log("\nThe backstop (orchestrator)");
check("a normal result passes unchanged", boundedToolResult("HTTP 200 OK\n{}") === "HTTP 200 OK\n{}");
const huge = boundedToolResult("y".repeat(5_000_000));
check(`a 5 MB result is cut to the cap (${MAX_TOOL_RESULT_CHARS}) and says so`, huge.length < MAX_TOOL_RESULT_CHARS + 300 && /result cut at 60000 of 5000000/.test(huge));
const orch = readFileSync(new URL("../../../packages/core/src/ai/orchestrator.ts", import.meta.url), "utf8");
check("both tool-result paths (integration and builtin) go through the cap", (orch.match(/content: boundedToolResult\(/g) ?? []).length === 2);
const integ = readFileSync(new URL("../lib/integrations.ts", import.meta.url), "utf8");
check("stripped before the API log records the body", integ.indexOf("withoutFileBytes(text)") > 0 && integ.indexOf("withoutFileBytes(text)") < integ.indexOf("record({ status: res.status, ok: res.ok, responseBody: text })"));

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
