# fresnel-models

A daily-built model catalog for Fresnel. A GitHub Actions job merges three sources into one JSON file, `public/catalog.json`, and GitHub Pages serves it. Fresnel clients read this file as their "remote" layer.

> Status: live. GitHub Pages serves the catalog at `https://fresnel-agent.github.io/fresnel-models/catalog.json`. The job runs daily and on manual trigger.

## Client layers

Fresnel builds its model list per model id. A later layer replaces an earlier one for the same model:

1. **Bundled**: the model list compiled into the app from `@earendil-works/pi-ai`.
2. **Remote**: `public/catalog.json` from this repository.
3. **Provider live**: the list a provider returns at runtime.
4. **User**: models the user defines.

This repository produces layer 2 only.

## What the job does

`scripts/generate.ts` runs three layers in order:

1. **pi-ai bundled chat models**, grouped by provider. The daily job takes the newest pi-ai first. Image and classifier models are not listed.
2. **models.dev** (`https://models.dev/api.json`). `status: "deprecated"` becomes `deprecated: true` on every model. A model that pi-ai does not list is added when it writes text, calls tools and needs no settings we do not know. The protocol and base URL are copied from pi-ai.
3. **`overrides.json`**: per-model patches, aliases, and retired ids. See the file's `$comment`.

**Held models.** A new model is held, not published, when its provider uses several protocols, or when it reasons and the provider's other reasoning models need settings (`compat`, `thinkingLevelMap`). The job keeps one issue, "Models waiting for confirmed settings", in step with the list and comments when a new one appears. A model is released when pi-ai adds it, or when someone confirms its settings in `overrides.json`.

**Retired models.** A model that both sources dropped stays listed as deprecated for 30 days (`state.json`), then leaves the file.

**Stops.** The run fails when a provider loses more than 20% of its models at once, or when a supported app version would drop a model (`bun run check-clients`; versions are the `pi-ai-*` aliases in `package.json`). To accept a loss, start the workflow by hand with `allow_loss`. A failed run opens an issue, "Catalog run failed", which closes after the next good run.

Before anything is written, the output is checked against the file format in `schema.ts`. Dangling references (an alias or `replacedBy` that names no listed model) also fail the run. A failed run writes nothing, and the last published catalog stays live.

`public/catalog.json` is written only when its content changes. `generatedAt` alone does not count as a change.

The workflow runs daily at 04:17 UTC. It also has a manual trigger. See `.github/workflows/catalog.yml`.

## File format

The format is defined in `schema.ts` and is a copy of the contract in the Fresnel repository (`packages/contracts/src/services/model-catalog.ts`). Keep the two in sync.

- `schemaVersion`: 1. `minClient`: 1. `generatedAt`: ISO 8601 time of the build. `modelDataAt`: ISO 8601 time of the pi-ai model data behind the file; a client with newer data keeps its own values for models it knows.
- `providers`: provider id to `{ models, aliases?, retired? }`.
- A model has `id`, `api`, `reasoning`, `input` (`text` and/or `image`), `cost` (USD per million tokens), `contextWindow`, `maxTokens`, and optional `name`, `baseUrl`, `compat`, `thinkingLevelMap`, `promptCache`, `deprecated`, `replacedBy`.
- `aliases`: old id to current model id. `retired`: removed ids with a `replacedBy` reference (`provider/id`).

Readers ignore unknown fields.

## Run locally

```sh
bun install
bun run generate
```

`bun test` plays the daily run end to end against a local models.dev.

The first run writes `public/catalog.json` and prints a summary. A second run with no upstream change prints `unchanged`.

## Known gaps

- Fields that the bundled pi-ai models carry but the format does not: `cost.tiers`, `inputLimits`, `headers`, and `provider`. They are dropped. A client that replaces a bundled model with its remote entry loses them.
- `compat` is checked as generic JSON. The contract's `DeepJsonObjectSchema` is not copied.
- In typebox 1.3.27 the provider-id pattern in the file schema does not reject non-matching keys. The contract has the same schema.
- The repository grows by one catalog version for each day the content changes.
