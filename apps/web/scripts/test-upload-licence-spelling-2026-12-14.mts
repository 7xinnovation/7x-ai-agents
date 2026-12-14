/**
 * Prod 14 Dec (conv 91ea8352): corporate rental, licence registry timed out,
 * Mira asked for "a copy of the trade licence" three times and the upload card
 * never appeared. trade_license is optional in the corporate journey, so the
 * guard keeps its card only when the prose names it — and the label says
 * "license" while Mira wrote "licence".
 */
import { collectedUploadGuard, namesDocument, asksHowToUpload } from "../lib/uploadGuard";

let pass = 0, fail = 0;
const ok = (name: string, cond: boolean) => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); };

const aliases = ["Trade license copy", "Tier 3 only", "trade license"];
const block = "```upload\nkey: trade_license\nlabel: Trade licence copy\n```\n";
const run = (prose: string, userAsked = false) => {
  const g = collectedUploadGuard(() => null, (k) => (k === "trade_license" && !userAsked ? { aliases } : null));
  return g.push(prose + block) + g.flush();
};

ok("licence (GB) names a license (US) label", namesDocument("Please upload a copy of the trade licence:", aliases));
ok("license still matches", namesDocument("Please upload the trade license", aliases));
ok("Arabic-free unrelated text does not match", !namesDocument("Please upload your passport", aliases));
const real = "The licence registry is unavailable right now, so I'll proceed with the uploaded trade licence document for verification.\n\nPlease upload a copy of the trade licence:\n\n";
ok("prod message keeps its upload card", run(real).includes("```upload"));
ok("unasked optional with no mention is still dropped", !run("Thanks, that's everything.\n\n").includes("```upload"));
ok("'How to upload, I can't see an attachment option?' asks to upload", asksHowToUpload("How to upload, I can't see an attachment option?"));
ok("Arabic 'how do I upload' asks to upload", asksHowToUpload("كيف ارفع الرخصة؟"));
ok("'I can't see it' alone is not an upload ask", !asksHowToUpload("I can't see it"));
ok("'Rent new corporate PO box' is not an upload ask", !asksHowToUpload("Rent new corporate PO box"));
ok("follow-up 'Here it is:' keeps the card when the customer asked how to upload", run("My apologies. Here it is:\n\n", true).includes("```upload"));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
