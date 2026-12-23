// What a day looks like for this repository, end to end: the real generator runs in a copy of the repository
// against a local models.dev. Only the network is fake.

import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteCatalogFile, RemoteCatalogModel } from "../schema.ts";

const ROOT = join(import.meta.dir, "..");
const NEW_MODEL = "claude-opus-9-9";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const released = {
  name: "Claude Opus 9.9",
  reasoning: true,
  tool_call: true,
  release_date: "2026-12-21",
  modalities: { input: ["text", "image"], output: ["text"] },
  cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  limit: { context: 1_000_000, output: 128_000 },
};

function repository() {
  const dir = mkdtempSync(join(tmpdir(), "fresnel-models-"));
  for (const name of ["scripts", "schema.ts", "package.json", "overrides.json"]) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  let models: Record<string, unknown> = {};
  let up = true;
  const server = Bun.serve({
    port: 0,
    fetch: () => (up ? Response.json({ anthropic: { models } }) : new Response("down", { status: 503 })),
  });
  cleanups.push(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const path = (name: string) => join(dir, name);
  const catalog = (): RemoteCatalogFile => JSON.parse(readFileSync(path("public/catalog.json"), "utf8"));
  return {
    path,
    catalog,
    upstream(next: Record<string, unknown>) {
      models = next;
    },
    goDown() {
      up = false;
    },
    async run() {
      const child = Bun.spawn([process.execPath, "scripts/generate.ts"], {
        cwd: dir,
        env: { ...process.env, MODELS_DEV_URL: server.url.href, ALLOW_LOSS: "" },
        stderr: "pipe",
        stdout: "ignore",
      });
      const stderr = await new Response(child.stderr).text();
      return { code: await child.exited, stderr };
    },
    model(id: string): RemoteCatalogModel | undefined {
      return catalog().providers["anthropic"]?.models.find((model) => model.id === id);
    },
    held(): string[] {
      const report: { held: { ref: string }[] } = JSON.parse(readFileSync(path("report.json"), "utf8"));
      return report.held.map((model) => model.ref);
    },
  };
}

test("a new reasoning model is held and reported, and goes out once a maintainer confirms its settings", async () => {
  const repo = repository();
  repo.upstream({ [NEW_MODEL]: released });
  expect(await repo.run()).toMatchObject({ code: 0 });
  expect(repo.model(NEW_MODEL)).toBeUndefined();
  expect(repo.held()).toEqual([`anthropic/${NEW_MODEL}`]);

  const thinkingLevelMap = { high: "high", max: "max", off: null };
  writeFileSync(
    repo.path("overrides.json"),
    JSON.stringify({ providers: { anthropic: { models: { [NEW_MODEL]: { compat: { forceAdaptiveThinking: true }, thinkingLevelMap } } } } }),
  );
  expect(await repo.run()).toMatchObject({ code: 0 });
  expect(repo.model(NEW_MODEL)).toMatchObject({ thinkingLevelMap, cost: { input: 4, output: 20 } });
  expect(repo.held()).toEqual([]);
}, 60_000);

test("a retired model is first marked deprecated and leaves the list after a month", async () => {
  const repo = repository();
  await repo.run();
  const file = repo.catalog();
  const [known] = file.providers["anthropic"]?.models ?? [];
  if (!known) throw new Error("expected Claude models");
  const old = { ...known, id: "claude-old-1" };
  const withOld = { ...file, providers: { ...file.providers, anthropic: { models: [...(file.providers["anthropic"]?.models ?? []), old] } } };
  writeFileSync(repo.path("public/catalog.json"), JSON.stringify(withOld));

  expect(await repo.run()).toMatchObject({ code: 0 });
  expect(repo.model(old.id)?.deprecated).toBe(true);

  writeFileSync(repo.path("state.json"), JSON.stringify({ gone: { [`anthropic/${old.id}`]: "2026-01-01" } }));
  expect(await repo.run()).toMatchObject({ code: 0 });
  expect(repo.model(old.id)).toBeUndefined();
}, 60_000);

test("when a source is down or half of a provider vanishes, the last catalog stays as it was", async () => {
  const repo = repository();
  await repo.run();
  const file = repo.catalog();
  const claude = file.providers["anthropic"]?.models ?? [];
  const doubled = [...claude, ...claude.map((model) => ({ ...model, id: `${model.id}-x` }))];
  const before = JSON.stringify({ ...file, providers: { ...file.providers, anthropic: { models: doubled } } });
  writeFileSync(repo.path("public/catalog.json"), before);

  const loss = await repo.run();
  expect(loss.code).toBe(1);
  expect(loss.stderr).toContain("anthropic lost");
  repo.goDown();
  const down = await repo.run();
  expect(down.code).toBe(1);
  expect(down.stderr).toContain("HTTP 503");
  expect(readFileSync(repo.path("public/catalog.json"), "utf8")).toBe(before);
}, 60_000);
