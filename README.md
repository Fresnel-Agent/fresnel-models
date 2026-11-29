# fresnel-models

A daily-built model catalog for Fresnel. A GitHub Actions job merges three sources into one JSON file, `public/catalog.json`, and GitHub Pages serves it. Fresnel clients read this file as their "remote" layer.

> Status: draft. <!-- TODO(T2-C3): replace this paragraph with the post-publication status after the repository is created and Pages is on. -->
> The repository is not created yet. Creating it, and turning on Pages with the GitHub Actions source, needs the owner's approval.

## Client layers

Fresnel builds its model list per model id. A later layer replaces an earlier one for the same model:

1. **Bundled**: the model list compiled into the app from `@earendil-works/pi-ai`.
2. **Remote**: `public/catalog.json` from this repository.
3. **Provider live**: the list a provider returns at runtime.
4. **User**: models the user defines.

This repository produces layer 2 only.

## What the job does

`scripts/generate.ts` runs three layers in order:

1. **pi-ai bundled chat models**, grouped by provider. Image and classifier models are not listed.
2. **models.dev additions** (`https://models.dev/api.json`). A model that pi-ai does not list is added only for providers whose bundled models all share one protocol (`api`) and one base URL. The protocol and base URL are copied from pi-ai. Models that pi-ai already lists keep their values. models.dev `status: "deprecated"` becomes `deprecated: true`.
3. **`overrides.json`**: per-model patches, aliases, and retired ids. See the file's `$comment`.

Before anything is written, the output is checked against the file format in `schema.ts`. Dangling references (an alias or `replacedBy` that names no listed model) also fail the run. A failed run writes nothing, and the last published catalog stays live.

`public/catalog.json` is written only when its content changes. `generatedAt` alone does not count as a change.

The workflow runs daily at 04:17 UTC. It also has a manual trigger. See `.github/workflows/catalog.yml`.

## File format

The format is defined in `schema.ts` and is a copy of the contract in the Fresnel repository (`packages/contracts/src/services/model-catalog.ts`). Keep the two in sync.

- `schemaVersion`: 1. `minClient`: 1. `generatedAt`: ISO 8601 time of the build.
- `providers`: provider id to `{ models, aliases?, retired? }`.
- A model has `id`, `api`, `reasoning`, `input` (`text` and/or `image`), `cost` (USD per million tokens), `contextWindow`, `maxTokens`, and optional `name`, `baseUrl`, `compat`, `thinkingLevelMap`, `promptCache`, `deprecated`, `replacedBy`.
- `aliases`: old id to current model id. `retired`: removed ids with a `replacedBy` reference (`provider/id`).

Readers ignore unknown fields.

## Run locally

```sh
bun install
bun run generate
```

The first run writes `public/catalog.json` and prints a summary. A second run with no upstream change prints `unchanged`.

## Known gaps

- Fields that the bundled pi-ai models carry but the format does not: `cost.tiers`, `inputLimits`, `headers`, and `provider`. They are dropped. A client that replaces a bundled model with its remote entry loses them.
- `compat` is checked as generic JSON. The contract's `DeepJsonObjectSchema` is not copied.
- In typebox 1.3.27 the provider-id pattern in the file schema does not reject non-matching keys. The contract has the same schema.
- The repository grows by one catalog version for each day the content changes.
