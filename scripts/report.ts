// Keeps two GitHub issues in step with the daily run. Needs `gh` with issue write access and GH_REPO.
//   bun scripts/report.ts held            one open issue lists the held models (report.json). New ones also get a
//                                         comment, so watchers are notified. It closes when nothing is held.
//   bun scripts/report.ts failed <url>    opens (or comments on) the failure issue
//   bun scripts/report.ts recovered       closes the failure issue
// `--print` writes what would be sent to stdout instead of calling GitHub.

import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

const REPORT_PATH = join(import.meta.dir, "..", "report.json");
const HELD_TITLE = "Models waiting for confirmed settings";
const FAILED_TITLE = "Catalog run failed";
/** Older models are counted, not listed */
const LIST_DAYS = 90;
const DAY_MS = 86_400_000;

const ReportShape = Type.Object({
  held: Type.Array(
    Type.Object({
      ref: Type.String(),
      name: Type.String(),
      released: Type.Union([Type.String(), Type.Null()]),
      reason: Type.Union([Type.Literal("settings"), Type.Literal("protocol")]),
    }),
  ),
});
const IssuesShape = Type.Array(
  Type.Object({ number: Type.Integer(), title: Type.String(), body: Type.String() }),
);

const print = process.argv.includes("--print");

function gh(args: readonly string[], input?: string): string {
  if (print && args[1] !== "list") {
    console.log(`gh ${args.join(" ")}\n${input ?? ""}`);
    return "";
  }
  const run = Bun.spawnSync(["gh", ...args], {
    ...(input === undefined ? {} : { stdin: new TextEncoder().encode(input) }),
  });
  if (run.exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString();
}

/** The open issue this script made with that title */
function openIssue(title: string): { readonly number: number; readonly body: string } | undefined {
  if (print) return undefined;
  const found: unknown = JSON.parse(
    gh(["issue", "list", "--state", "open", "--author", "app/github-actions", "--limit", "100", "--json", "number,title,body"]),
  );
  if (!Value.Check(IssuesShape, found)) throw new Error("gh issue list returned an unexpected shape");
  return found.find((issue) => issue.title === title);
}

/** models.dev text goes into a public issue: keep it inside one code span */
function code(text: string): string {
  return `\`${text.replace(/[`|\r\n]/g, " ").slice(0, 200)}\``;
}

const WHY = {
  settings: "reasoning settings unknown",
  protocol: "provider uses several protocols",
} as const;

async function reportHeld(): Promise<void> {
  const report: unknown = await Bun.file(REPORT_PATH).json();
  if (!Value.Check(ReportShape, report)) throw new Error("report.json is invalid");
  const issue = openIssue(HELD_TITLE);
  if (report.held.length === 0) {
    if (issue) gh(["issue", "close", String(issue.number), "--comment", "Nothing is held any more."]);
    return;
  }
  const recent = report.held.filter(
    (model) => model.released !== null && Date.now() - Date.parse(model.released) < LIST_DAYS * DAY_MS,
  );
  const older = report.held.length - recent.length;
  const body = [
    "These models are out, but the catalog does not publish them because nobody has confirmed how to call them.",
    "",
    "A model leaves this list by itself when pi-ai adds it. To release one sooner, call it once, then add an entry under",
    "`providers.<provider>.models` in `overrides.json` with its `compat` and `thinkingLevelMap`",
    "(and `api` and `baseUrl` when the provider uses several protocols).",
    "",
    "| Model | Released | Why it waits |",
    "|---|---|---|",
    ...recent.map((model) => `| ${code(model.ref)} | ${model.released ?? ""} | ${WHY[model.reason]} |`),
    "",
    `${older} models older than ${LIST_DAYS} days are also held.`,
    "",
  ].join("\n");
  if (!issue) {
    gh(["issue", "create", "--title", HELD_TITLE, "--body-file", "-"], body);
    return;
  }
  const added = recent.filter((model) => !issue.body.includes(`| ${code(model.ref)} |`));
  gh(["issue", "edit", String(issue.number), "--body-file", "-"], body);
  if (added.length > 0) {
    const lines = added.map((model) => `- ${code(model.ref)}: ${WHY[model.reason]}`);
    gh(["issue", "comment", String(issue.number), "--body-file", "-"], `New today:\n${lines.join("\n")}\n`);
  }
}

function reportFailed(url: string): void {
  const text = `The last published catalog stays live. Log: ${url}\n`;
  const issue = openIssue(FAILED_TITLE);
  if (issue) gh(["issue", "comment", String(issue.number), "--body-file", "-"], text);
  else gh(["issue", "create", "--title", FAILED_TITLE, "--body-file", "-"], text);
}

function reportRecovered(): void {
  const issue = openIssue(FAILED_TITLE);
  if (issue) gh(["issue", "close", String(issue.number), "--comment", "The catalog run works again."]);
}

const [command, url] = process.argv.slice(2).filter((arg) => arg !== "--print");
if (command === "held") await reportHeld();
else if (command === "failed" && url) reportFailed(url);
else if (command === "recovered") reportRecovered();
else throw new Error("usage: report.ts held | failed <url> | recovered [--print]");
