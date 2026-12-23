// Standalone copy of the remote model catalog file format (schemaVersion 1, minClient 1).
// Keep in sync with fresnel packages/contracts/src/services/model-catalog.ts.
//
// Gap: the contract's compat check uses DeepJsonObjectSchema from its conversation module,
// which this repo does not copy. Here `compat` is checked as a plain recursive JSON object.
// Tighten it to the contract rule when the two are synced.

import { Type } from "typebox";

/** Format version of the file this repo writes */
export const MODEL_CATALOG_SCHEMA_VERSION = 1;

/** Lowest client reader version that can read the file */
export const MODEL_CATALOG_MIN_CLIENT = 1;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** One JSON value, recursively (see the gap note above) */
const JsonValueSchema = Type.Cyclic(
  {
    Json: Type.Union([
      Type.String(),
      Type.Number(),
      Type.Boolean(),
      Type.Null(),
      Type.Array(Type.Ref("Json")),
      Type.Record(Type.String(), Type.Ref("Json")),
    ]),
  },
  "Json",
);

const Id = Type.String({ minLength: 1, maxLength: 200 });
const Ref = Type.String({ minLength: 3, maxLength: 200, pattern: "^[^/]+/.+$" });
const Price = Type.Number({ minimum: 0 });

const costShape = Type.Object({
  input: Price,
  output: Price,
  cacheRead: Price,
  cacheWrite: Price,
});

const modelShape = Type.Object({
  id: Id,
  name: Type.Optional(Type.String({ maxLength: 200 })),
  api: Type.String({ minLength: 1, maxLength: 64 }),
  baseUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  reasoning: Type.Boolean(),
  input: Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]), { maxItems: 2 }),
  cost: costShape,
  contextWindow: Type.Integer({ minimum: 1 }),
  maxTokens: Type.Integer({ minimum: 1 }),
  compat: Type.Optional(Type.Record(Type.String(), JsonValueSchema)),
  thinkingLevelMap: Type.Optional(
    Type.Record(Type.String(), Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
  ),
  promptCache: Type.Optional(
    Type.Object({
      short: Type.Optional(Type.Number({ minimum: 0 })),
      long: Type.Optional(Type.Number({ minimum: 0 })),
    }),
  ),
  deprecated: Type.Optional(Type.Boolean()),
  replacedBy: Type.Optional(Ref),
});

const providerShape = Type.Object({
  models: Type.Array(modelShape, { maxItems: 2000 }),
  aliases: Type.Optional(Type.Record(Type.String(), Id)),
  retired: Type.Optional(Type.Array(Type.Object({ id: Id, replacedBy: Ref }), { maxItems: 2000 })),
});

const fileShape = Type.Object({
  schemaVersion: Type.Integer({ minimum: 1 }),
  minClient: Type.Integer({ minimum: 0 }),
  generatedAt: Type.String({ minLength: 1, maxLength: 40 }),
  modelDataAt: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  providers: Type.Record(Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" }), providerShape),
});

/** One model in the remote file. Unknown fields are ignored by readers */
export const RemoteCatalogModelSchema = modelShape;

/** The whole remote file. Unknown fields are ignored by readers */
export const RemoteCatalogFileSchema = fileShape;

export interface RemoteCatalogCost {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface RemoteCatalogModel {
  readonly id: string;
  readonly name?: string;
  /** pi-ai protocol id (`anthropic-messages` and so on) */
  readonly api: string;
  /** Missing means the provider's default base URL */
  readonly baseUrl?: string;
  readonly reasoning: boolean;
  readonly input: readonly ("text" | "image")[];
  /** USD per million tokens */
  readonly cost: RemoteCatalogCost;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly compat?: JsonObject;
  readonly thinkingLevelMap?: Readonly<Record<string, string | null>>;
  readonly promptCache?: { readonly short?: number; readonly long?: number };
  readonly deprecated?: boolean;
  /** Replacement reference, `provider/id` */
  readonly replacedBy?: string;
}

export interface RemoteCatalogRetired {
  readonly id: string;
  readonly replacedBy: string;
}

export interface RemoteCatalogProvider {
  readonly models: readonly RemoteCatalogModel[];
  /** Old id -> current model id */
  readonly aliases?: Readonly<Record<string, string>>;
  readonly retired?: readonly RemoteCatalogRetired[];
}

export interface RemoteCatalogFile {
  readonly schemaVersion: number;
  /** Lowest reader version that can read this file */
  readonly minClient: number;
  /** ISO 8601 build time */
  readonly generatedAt: string;
  /** ISO 8601 time of the pi-ai model data behind this file. A client with newer data keeps its own values */
  readonly modelDataAt?: string;
  /** provider id -> that provider's models */
  readonly providers: Readonly<Record<string, RemoteCatalogProvider>>;
}
