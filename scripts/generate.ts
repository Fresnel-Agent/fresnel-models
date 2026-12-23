// Builds public/catalog.json, the remote model catalog file (format: ../schema.ts).
// Three layers, applied in order. A later layer replaces an earlier one per model id:
//   1. pi-ai bundled chat models. pi-ai owns the request settings (protocol, compat, thinking levels, cache life)
//   2. models.dev: deprecation flags for every model, and models that pi-ai does not list, for
//      providers whose bundled models all share one protocol (`api`) and one base URL
//   3. overrides.json: model patches, aliases, retired ids
// A models.dev model whose request settings nobody has confirmed is held: it is not published, and
// report.json lists it so the workflow can open an issue. An entry in overrides.json releases it.
// A model that both sources dropped stays listed as deprecated for GONE_DAYS (dates in state.json).
// Run from the repo root: `bun run generate`

import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinModels, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import {
  MODEL_CATALOG_MIN_CLIENT,
  MODEL_CATALOG_SCHEMA_VERSION,
  type JsonObject,
  RemoteCatalogFileSchema,
  RemoteCatalogModelSchema,
  type RemoteCatalogFile,
  type RemoteCatalogModel,
  type RemoteCatalogProvider,
  type RemoteCatalogRetired,
} from "../schema.ts";

const ROOT = join(import.meta.dir, "..");
const CATALOG_PATH = join(ROOT, "public", "catalog.json");
const INDEX_PATH = join(ROOT, "public", "index.html");
const OVERRIDES_PATH = join(ROOT, "overrides.json");
const PI_AI_PACKAGE_PATH = join(ROOT, "node_modules", "@earendil-works", "pi-ai", "package.json");
const STATE_PATH = join(ROOT, "state.json");
const REPORT_PATH = join(ROOT, "report.json");
const MODELS_DEV_URL = process.env["MODELS_DEV_URL"] ?? "https://models.dev/api.json";

/** Days a model that both sources dropped stays listed as deprecated */
const GONE_DAYS = 30;
/** The run fails when one provider loses more than this share of its models at once */
const MAX_LOSS = 0.2;
/** Providers with fewer models than this are not checked for loss */
const LOSS_MIN_MODELS = 10;
const DAY_MS = 86_400_000;

const INDEX_HTML = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>fresnel-models</title>
<h1>fresnel-models</h1>
<p>Model catalog for Fresnel: <a href="catalog.json">catalog.json</a></p>
`;

// models.dev is external data. Each entry is checked before use.
const DevRootShape = Type.Record(Type.String(), Type.Unknown());
const DevProviderShape = Type.Object({ models: Type.Record(Type.String(), Type.Unknown()) });
const DevModelShape = Type.Object({
  name: Type.String(),
  reasoning: Type.Optional(Type.Boolean()),
  status: Type.Optional(Type.String()),
  tool_call: Type.Optional(Type.Boolean()),
  release_date: Type.Optional(Type.String()),
  modalities: Type.Optional(
    Type.Object({
      input: Type.Array(Type.String()),
      output: Type.Optional(Type.Array(Type.String())),
    }),
  ),
  cost: Type.Object({
    input: Type.Number({ minimum: 0 }),
    output: Type.Number({ minimum: 0 }),
    cache_read: Type.Optional(Type.Number({ minimum: 0 })),
    cache_write: Type.Optional(Type.Number({ minimum: 0 })),
  }),
  limit: Type.Object({
    context: Type.Integer({ minimum: 1 }),
    output: Type.Integer({ minimum: 1 }),
  }),
});

// overrides.json is hand-written. A model patch is a partial model; the id cannot change.
const OverridesShape = Type.Object({
  $comment: Type.Optional(Type.String()),
  providers: Type.Optional(
    Type.Record(
      Type.String(),
      Type.Object({
        models: Type.Optional(
          Type.Record(Type.String(), Type.Partial(Type.Omit(RemoteCatalogModelSchema, ["id"]))),
        ),
        aliases: Type.Optional(Type.Record(Type.String(), Type.String({ minLength: 1 }))),
        retired: Type.Optional(
          Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), replacedBy: Type.String() })),
        ),
      }),
    ),
  ),
});

/** When a model was first missing from both sources, by `provider/id` */
const StateShape = Type.Object({ gone: Type.Record(Type.String(), Type.String()) });

/** A model that is out but not published because its request settings are not confirmed */
export interface HeldModel {
  readonly ref: string;
  readonly name: string;
  readonly released: string | null;
  readonly reason: "settings" | "protocol";
}

type DevModel = Static<typeof DevModelShape>;
type ModelMap = Map<string, RemoteCatalogModel>;

interface Stats {
  bundled: number;
  added: number;
  held: number;
  gone: number;
  incomplete: number;
  patches: number;
  aliases: number;
  retired: number;
}

/** Copies a value through JSON so it has plain JSON types. The written file is checked by Value.Check. */
function jsonCopy<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value));
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedEntries<V>(map: ReadonlyMap<string, V>): [string, V][] {
  return [...map.entries()].sort(([a], [b]) => byText(a, b));
}

/** Layer 1: a pi-ai chat model in the remote shape. Fields outside the format are dropped. */
function fromBundled(model: Model<Api>): RemoteCatalogModel {
  return {
    id: model.id,
    name: model.name,
    api: model.api,
    // pi-ai uses "" for some providers; the format wants the field absent then.
    ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
    reasoning: model.reasoning,
    input: model.input,
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...(model.compat ? { compat: jsonCopy<JsonObject>(model.compat) } : {}),
    ...(model.thinkingLevelMap
      ? { thinkingLevelMap: jsonCopy<Record<string, string | null>>(model.thinkingLevelMap) }
      : {}),
    ...(model.promptCache
      ? { promptCache: jsonCopy<{ short?: number; long?: number }>(model.promptCache) }
      : {}),
  };
}

function isInputModality(value: string): value is "text" | "image" {
  return value === "text" || value === "image";
}

function inputModalities(raw: DevModel): ("text" | "image")[] {
  const kept = (raw.modalities?.input ?? []).filter(isInputModality);
  return kept.length > 0 ? kept : ["text"];
}

/** Layer 2: a models.dev model in the remote shape, with the protocol and base URL copied from pi-ai. */
function fromModelsDev(id: string, raw: DevModel, api: string, baseUrl: string | undefined): RemoteCatalogModel {
  return {
    id,
    name: raw.name,
    api,
    ...(baseUrl ? { baseUrl } : {}),
    reasoning: raw.reasoning ?? false,
    input: inputModalities(raw),
    cost: {
      input: raw.cost.input,
      output: raw.cost.output,
      // No published cache price means no known discount, so cached tokens count at the input price
      cacheRead: raw.cost.cache_read ?? raw.cost.input,
      cacheWrite: raw.cost.cache_write ?? raw.cost.input,
    },
    contextWindow: raw.limit.context,
    maxTokens: raw.limit.output,
    ...(raw.status === "deprecated" ? { deprecated: true } : {}),
  };
}

/** Fresnel is an agent: a model has to write text and call tools */
function isAgentChat(raw: DevModel): boolean {
  return (raw.modalities?.output ?? ["text"]).includes("text") && raw.tool_call !== false;
}

function hasSettings(model: RemoteCatalogModel): boolean {
  return model.compat !== undefined || model.thinkingLevelMap !== undefined;
}

async function readGone(): Promise<Map<string, string>> {
  const file = Bun.file(STATE_PATH);
  if (!(await file.exists())) return new Map();
  const parsed: unknown = JSON.parse(await file.text());
  if (!Value.Check(StateShape, parsed)) throw new Error("state.json is invalid");
  return new Map(Object.entries(parsed.gone));
}

async function fetchModelsDev(): Promise<unknown> {
  const response = await fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`models.dev answered HTTP ${response.status}`);
  return response.json();
}

/** Everything except generatedAt. Two builds with the same key hold the same catalog. */
function contentKey(file: RemoteCatalogFile): string {
  return JSON.stringify({
    schemaVersion: file.schemaVersion,
    minClient: file.minClient,
    modelDataAt: file.modelDataAt,
    providers: file.providers,
  });
}

/** The file already on disk, or undefined when it is missing or no longer valid. */
async function readPrevious(): Promise<RemoteCatalogFile | undefined> {
  const file = Bun.file(CATALOG_PATH);
  if (!(await file.exists())) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return undefined; // unreadable old file: it is rewritten below
  }
  return Value.Check(RemoteCatalogFileSchema, parsed) ? parsed : undefined;
}

async function main(): Promise<void> {
  const warnings: string[] = [];
  const errors: string[] = [];
  const stats: Stats = {
    bundled: 0,
    added: 0,
    held: 0,
    gone: 0,
    incomplete: 0,
    patches: 0,
    aliases: 0,
    retired: 0,
  };

  // Layer 1: pi-ai bundled chat models (image and classifier models are not listed)
  const catalog = new Map<string, ModelMap>();
  for (const model of builtinModels().getModelsOfType("chat")) {
    const models: ModelMap = catalog.get(model.provider) ?? new Map();
    models.set(model.id, fromBundled(model));
    catalog.set(model.provider, models);
    stats.bundled++;
  }

  const overridesRoot: unknown = JSON.parse(await Bun.file(OVERRIDES_PATH).text());
  if (!Value.Check(OverridesShape, overridesRoot)) {
    const issues = [...Value.Errors(OverridesShape, overridesRoot)].map((e) => `${e.instancePath} ${e.message}`);
    throw new Error(`overrides.json is invalid:\n  ${issues.join("\n  ")}`);
  }

  // Layer 2: models.dev flags and additions
  const held: HeldModel[] = [];
  const notChat = new Set<string>();
  const devRoot: unknown = await fetchModelsDev();
  if (!Value.Check(DevRootShape, devRoot)) throw new Error("models.dev: top level is not an object");
  for (const [providerId, models] of sortedEntries(catalog)) {
    const devProvider: unknown = devRoot[providerId];
    if (!Value.Check(DevProviderShape, devProvider)) continue;
    const own = [...models.values()];
    const [first] = own;
    if (!first) continue;
    const oneProtocol =
      new Set(own.map((model) => model.api)).size === 1 && new Set(own.map((model) => model.baseUrl ?? "")).size === 1;
    // Where pi-ai gives its reasoning models settings, a reasoning model without them is not usable yet
    const needsSettings = own.some((model) => model.reasoning && hasSettings(model));
    const confirmed = overridesRoot.providers?.[providerId]?.models ?? {};
    for (const [id, raw] of Object.entries(devProvider.models)) {
      const listedModel = models.get(id);
      if (!Value.Check(DevModelShape, raw)) {
        if (!listedModel) stats.incomplete++;
        continue;
      }
      if (listedModel) {
        if (raw.status === "deprecated") models.set(id, { ...listedModel, deprecated: true });
        continue;
      }
      if (!isAgentChat(raw)) {
        notChat.add(`${providerId}/${id}`);
        continue;
      }
      const entry = confirmed[id];
      const reason =
        !oneProtocol && entry?.api === undefined
          ? "protocol"
          : needsSettings && raw.reasoning === true && entry === undefined
            ? "settings"
            : null;
      if (reason !== null) {
        if (raw.status !== "deprecated") {
          held.push({ ref: `${providerId}/${id}`, name: raw.name, released: raw.release_date ?? null, reason });
          stats.held++;
        }
        continue;
      }
      models.set(id, fromModelsDev(id, raw, first.api, first.baseUrl));
      stats.added++;
    }
  }

  // Models published before that no source lists any more: deprecated first, removed after GONE_DAYS
  const previous = await readPrevious();
  const goneBefore = await readGone();
  const gone = new Map<string, string>();
  const heldRefs = new Set(held.map((model) => model.ref));
  const today = new Date().toISOString().slice(0, 10);
  for (const [providerId, provider] of Object.entries(previous?.providers ?? {})) {
    const models = catalog.get(providerId);
    if (!models) {
      errors.push(`provider ${providerId} disappeared (${provider.models.length} models)`);
      continue;
    }
    let lost = 0;
    for (const model of provider.models) {
      const ref = `${providerId}/${model.id}`;
      if (models.has(model.id) || heldRefs.has(ref) || notChat.has(ref)) continue;
      const since = goneBefore.get(ref);
      if (since === undefined) lost++;
      else if (Date.parse(today) - Date.parse(since) >= GONE_DAYS * DAY_MS) continue;
      gone.set(ref, since ?? today);
      models.set(model.id, { ...model, deprecated: true });
      stats.gone++;
    }
    if (provider.models.length >= LOSS_MIN_MODELS && lost > provider.models.length * MAX_LOSS && process.env["ALLOW_LOSS"] !== "1") {
      errors.push(`${providerId} lost ${lost} of ${provider.models.length} models at once (ALLOW_LOSS=1 accepts it)`);
    }
  }

  // Layer 3: overrides.json
  const aliases = new Map<string, Record<string, string>>();
  const retired = new Map<string, RemoteCatalogRetired[]>();
  for (const [providerId, entry] of Object.entries(overridesRoot.providers ?? {})) {
    const models = catalog.get(providerId);
    if (!models) {
      warnings.push(`overrides: unknown provider ${providerId}`);
      continue;
    }
    for (const [modelId, patch] of Object.entries(entry.models ?? {})) {
      const current = models.get(modelId);
      if (!current) {
        warnings.push(`overrides: no model ${providerId}/${modelId}, patch not applied`);
        continue;
      }
      models.set(modelId, { ...current, ...patch, id: current.id });
      stats.patches++;
    }
    const providerAliases: Record<string, string> = {};
    for (const [oldId, targetId] of Object.entries(entry.aliases ?? {})) {
      if (models.has(oldId)) errors.push(`alias ${providerId}/${oldId} is also a model id`);
      if (!models.has(targetId)) errors.push(`alias ${providerId}/${oldId} -> ${targetId}: no such model`);
      providerAliases[oldId] = targetId;
      stats.aliases++;
    }
    if (Object.keys(providerAliases).length > 0) aliases.set(providerId, providerAliases);
    const providerRetired: RemoteCatalogRetired[] = [];
    for (const item of entry.retired ?? []) {
      if (models.has(item.id)) errors.push(`retired ${providerId}/${item.id} is still listed`);
      providerRetired.push({ id: item.id, replacedBy: item.replacedBy });
      stats.retired++;
    }
    if (providerRetired.length > 0) retired.set(providerId, providerRetired);
  }

  // Build the file: providers and models sorted by id
  const providers: Record<string, RemoteCatalogProvider> = {};
  for (const [providerId, models] of sortedEntries(catalog)) {
    const providerAliases = aliases.get(providerId);
    const providerRetired = retired.get(providerId);
    providers[providerId] = {
      models: [...models.values()].sort((a, b) => byText(a.id, b.id)),
      ...(providerAliases
        ? { aliases: Object.fromEntries(Object.entries(providerAliases).sort(([a], [b]) => byText(a, b))) }
        : {}),
      ...(providerRetired
        ? { retired: [...providerRetired].sort((a, b) => byText(a.id, b.id)) }
        : {}),
    };
  }
  const modelDataAt = getBuiltinModelDataGeneratedAt();
  const file: RemoteCatalogFile = {
    schemaVersion: MODEL_CATALOG_SCHEMA_VERSION,
    minClient: MODEL_CATALOG_MIN_CLIENT,
    generatedAt: new Date().toISOString(),
    ...(modelDataAt === undefined ? {} : { modelDataAt: new Date(modelDataAt).toISOString() }),
    providers,
  };

  // Reference checks: replacedBy and retired targets must name a listed model
  const listed = (ref: string): boolean => {
    const slash = ref.indexOf("/");
    return slash > 0 && (catalog.get(ref.slice(0, slash))?.has(ref.slice(slash + 1)) ?? false);
  };
  for (const [providerId, models] of sortedEntries(catalog)) {
    for (const model of models.values()) {
      if (model.replacedBy && !listed(model.replacedBy)) {
        errors.push(`${providerId}/${model.id}: replacedBy ${model.replacedBy} is not a listed model`);
      }
    }
  }
  for (const [providerId, items] of retired) {
    for (const item of items) {
      if (!listed(item.replacedBy)) errors.push(`retired ${providerId}/${item.id}: replacedBy ${item.replacedBy} is not a listed model`);
    }
  }

  // Validate the exact bytes that would be written
  const text = `${JSON.stringify(file, null, 2)}\n`;
  const check: unknown = JSON.parse(text);
  if (!Value.Check(RemoteCatalogFileSchema, check)) {
    for (const issue of Value.Errors(RemoteCatalogFileSchema, check)) {
      errors.push(`schema ${issue.instancePath} ${issue.message}`);
    }
  }
  for (const warning of warnings) console.log(`warning: ${warning}`);
  if (errors.length > 0) {
    throw new Error(`catalog failed validation (${errors.length}):\n  ${errors.slice(0, 50).join("\n  ")}`);
  }

  // Write only when the content changed (generatedAt alone does not count)
  const changed = !previous || contentKey(previous) !== contentKey(file);
  if (changed) await Bun.write(CATALOG_PATH, text);
  await Bun.write(STATE_PATH, `${JSON.stringify({ gone: Object.fromEntries(sortedEntries(gone)) }, null, 2)}\n`);
  held.sort((a, b) => byText(b.released ?? "", a.released ?? "") || byText(a.ref, b.ref));
  await Bun.write(REPORT_PATH, `${JSON.stringify({ held }, null, 2)}\n`);
  if (!(await Bun.file(INDEX_PATH).exists())) await Bun.write(INDEX_PATH, INDEX_HTML);

  const piAi: { version?: string } = await Bun.file(PI_AI_PACKAGE_PATH).json();
  const providerCount = Object.keys(providers).length;
  const modelCount = Object.values(providers).reduce((sum, provider) => sum + provider.models.length, 0);
  console.log(`pi-ai ${piAi.version ?? "unknown"}: ${stats.bundled} bundled chat models`);
  console.log(
    `models.dev: +${stats.added} models, held ${stats.held}, skipped ${notChat.size} (no text output or tools) and ${stats.incomplete} (incomplete)`,
  );
  console.log(`gone from both sources, still listed as deprecated: ${stats.gone}`);
  console.log(`overrides: ${stats.patches} patches, ${stats.aliases} aliases, ${stats.retired} retired`);
  console.log(`catalog: ${providerCount} providers, ${modelCount} models`);
  console.log(changed ? `wrote ${CATALOG_PATH} (${text.length} bytes)` : "unchanged");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
