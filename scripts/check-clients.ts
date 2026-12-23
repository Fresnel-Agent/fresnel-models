// Reads public/catalog.json the way released Fresnel apps do. An app drops a model whose settings do not fit the
// schema of the pi-ai version it ships, so a model that any supported version would drop fails the run.
// Supported versions are the `pi-ai-*` aliases in package.json plus the current one.

import { join } from "node:path";
import { Value } from "typebox/value";
import packageJson from "../package.json" with { type: "json" };
import type { RemoteCatalogFile } from "../schema.ts";

/** Same pairs as `compatOf` in fresnel packages/core-models/src/catalog-file.ts */
const COMPAT_SCHEMA: Readonly<Record<string, string>> = {
  "openai-completions": "OpenAICompletionsCompatSchema",
  "openai-responses": "OpenAIResponsesCompatSchema",
  "azure-openai-responses": "OpenAIResponsesCompatSchema",
  "openai-codex-responses": "OpenAIResponsesCompatSchema",
  "anthropic-messages": "AnthropicMessagesCompatSchema",
  "bedrock-converse-stream": "BedrockCompatSchema",
  "mistral-conversations": "MistralConversationsCompatSchema",
  "google-generative-ai": "GoogleCompatSchema",
  "google-vertex": "GoogleCompatSchema",
};

const file: RemoteCatalogFile = await Bun.file(join(import.meta.dir, "..", "public", "catalog.json")).json();
const versions = Object.keys(packageJson.dependencies).filter(
  (name) => name === "@earendil-works/pi-ai" || name.startsWith("pi-ai-"),
);
let failed = false;
for (const version of versions) {
  const compat = await import(`${version}/providers/compat-schema`);
  const model = await import(`${version}/providers/model-schema`);
  const fits = (schema: unknown, value: unknown): boolean =>
    value === undefined || (schema !== undefined && Value.Check(schema as never, value));
  const dropped = Object.entries(file.providers).flatMap(([providerId, provider]) =>
    provider.models
      .filter(
        (entry) =>
          !fits(compat[COMPAT_SCHEMA[entry.api] ?? ""], entry.compat) ||
          !fits(model.ThinkingLevelMapSchema, entry.thinkingLevelMap) ||
          !fits(model.ModelPromptCacheSchema, entry.promptCache),
      )
      .map((entry) => `${providerId}/${entry.id}`),
  );
  console.log(`${version}: ${dropped.length} models dropped`);
  if (dropped.length > 0) {
    failed = true;
    console.error(`  ${dropped.slice(0, 20).join("\n  ")}`);
  }
}
if (failed) process.exitCode = 1;
