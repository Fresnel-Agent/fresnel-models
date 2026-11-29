// Builds public/catalog.json, the remote model catalog file (format: ../schema.ts).
// Three layers, applied in order. A later layer replaces an earlier one per model id:
//   1. pi-ai bundled chat models
//   2. models.dev models that pi-ai does not list, for providers whose bundled models
//      all share one protocol (`api`) and one base URL
//   3. overrides.json: model patches, aliases, retired ids
// Run from the repo root: `bun run generate`

import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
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
const MODELS_DEV_URL = "https://models.dev/api.json";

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
  modalities: Type.Optional(Type.Object({ input: Type.Array(Type.String()) })),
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

type DevModel = Static<typeof DevModelShape>;
type ModelMap = Map<string, RemoteCatalogModel>;

interface Stats {
  bundled: number;
  added: number;
  skipped: { mixedProtocol: number; incomplete: number };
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
      cacheRead: raw.cost.cache_read ?? 0,
      cacheWrite: raw.cost.cache_write ?? 0,
    },
    contextWindow: raw.limit.context,
    maxTokens: raw.limit.output,
    ...(raw.status === "deprecated" ? { deprecated: true } : {}),
  };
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
    skipped: { mixedProtocol: 0, incomplete: 0 },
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

  // Layer 2: models.dev additions
  const devRoot: unknown = await fetchModelsDev();
  if (!Value.Check(DevRootShape, devRoot)) throw new Error("models.dev: top level is not an object");
  for (const [providerId, models] of sortedEntries(catalog)) {
    const devProvider: unknown = devRoot[providerId];
    if (!Value.Check(DevProviderShape, devProvider)) continue;
    const ownIds = new Set(models.keys());
    const candidates = Object.entries(devProvider.models).filter(([id]) => !ownIds.has(id));
    if (candidates.length === 0) continue;
    const own = [...models.values()];
    const apis = new Set(own.map((model) => model.api));
    const bases = new Set(own.map((model) => model.baseUrl ?? ""));
    const [first] = own;
    if (!first || apis.size !== 1 || bases.size !== 1) {
      stats.skipped.mixedProtocol += candidates.length;
      continue;
    }
    for (const [id, raw] of candidates) {
      if (!Value.Check(DevModelShape, raw)) {
        stats.skipped.incomplete++;
        continue;
      }
      models.set(id, fromModelsDev(id, raw, first.api, first.baseUrl));
      stats.added++;
    }
  }

  // Layer 3: overrides.json
  const overridesRoot: unknown = JSON.parse(await Bun.file(OVERRIDES_PATH).text());
  if (!Value.Check(OverridesShape, overridesRoot)) {
    const issues = [...Value.Errors(OverridesShape, overridesRoot)].map((e) => `${e.instancePath} ${e.message}`);
    throw new Error(`overrides.json is invalid:\n  ${issues.join("\n  ")}`);
  }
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
  const file: RemoteCatalogFile = {
    schemaVersion: MODEL_CATALOG_SCHEMA_VERSION,
    minClient: MODEL_CATALOG_MIN_CLIENT,
    generatedAt: new Date().toISOString(),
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
  const previous = await readPrevious();
  const changed = !previous || contentKey(previous) !== contentKey(file);
  if (changed) await Bun.write(CATALOG_PATH, text);
  if (!(await Bun.file(INDEX_PATH).exists())) await Bun.write(INDEX_PATH, INDEX_HTML);

  const piAi: { version?: string } = await Bun.file(PI_AI_PACKAGE_PATH).json();
  const providerCount = Object.keys(providers).length;
  const modelCount = Object.values(providers).reduce((sum, provider) => sum + provider.models.length, 0);
  console.log(`pi-ai ${piAi.version ?? "unknown"}: ${stats.bundled} bundled chat models`);
  console.log(
    `models.dev: +${stats.added} models, skipped ${stats.skipped.mixedProtocol} (mixed protocol or base URL) and ${stats.skipped.incomplete} (incomplete)`,
  );
  console.log(`overrides: ${stats.patches} patches, ${stats.aliases} aliases, ${stats.retired} retired`);
  console.log(`catalog: ${providerCount} providers, ${modelCount} models`);
  console.log(changed ? `wrote ${CATALOG_PATH} (${text.length} bytes)` : "unchanged");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
