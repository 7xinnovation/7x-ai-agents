/**
 * A developer application for LOCAL testing of the A2A doorway, with its key.
 *
 * The portal issues an application's API key once, to the person who created
 * it, and keeps only a hash — so a local run of the A2A test scripts had no key
 * to use unless somebody clicked through the portal first. This creates (or
 * rotates) an application under the first admin account on the database the
 * env file names and prints the key, for the --key flag of
 * test-a2a-journeys-2026-10-15.ts and test-a2a-sandbox-2026-10-14.ts.
 *
 * Refuses a production database on purpose: a key printed to a terminal is a
 * key in a terminal's history.
 *
 * From apps/web:
 *   npx tsx scripts/dev-developer-app-2026-12-15.ts --env ../../.env [--name "Local QA 2026-12-15"]
 */
import { config } from "dotenv";
import { resolve } from "node:path";
import { databaseUrlFromArgs } from "./lib/envFile";

const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(n);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1]! : d;
};

async function main() {
  const url = databaseUrlFromArgs();
  if (/prod/i.test(url) && !/localhost|neon\.tech/i.test(url)) throw new Error("refusing: this looks like a production database");
  process.env.DATABASE_URL = url;
  config({ path: resolve(process.cwd(), "../../.env") });
  const { getDb, developerAccounts } = await import("@dialog/db");
  const { createApp } = await import("../lib/developer/accounts");
  const { asc } = await import("drizzle-orm");
  const accounts = await getDb().select().from(developerAccounts).orderBy(asc(developerAccounts.createdAt)).limit(20);
  const admin = accounts.find((a) => (a as { role?: string }).role === "admin") ?? accounts[0];
  if (!admin) throw new Error("no developer account on this database; run provision-developer-account-2026-10-14.ts first");
  const name = arg("--name", `Local QA ${new Date().toISOString().slice(0, 10)}`);
  const made = await createApp(admin.id, name);
  console.log(`account  ${admin.email ?? admin.id}`);
  console.log(`app      ${made.app.name} (${made.app.id}) agents ${JSON.stringify(made.app.agentSlugs)}`);
  console.log(`clientId ${made.app.clientId}`);
  console.log(`secret   ${made.clientSecret}`);
  console.log(`apiKey   ${made.apiKey}`);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
