# pi-dock: the Alu Dock agent engine

Alu Dock maintains this engine for two modes: coding and the resident assistant. They use the same agent loop, model and credential handling, session format, tools and retry machinery. Each Work runs in its own process. Keep the package names, `pi` command, existing extensions, settings and conversation files usable. Adopting upstream releases wholesale is not a goal.

`AgentSession` owns the coding environment. `AssistantSession` uses the same session agent with read-only file tools and explicitly supplied tools, a private opening, wakeups and rolling handoffs. It does not discover projects, shell commands or coding extensions. Dock provides the owner's settings, memory store, notifications and Work control. None of those are imported into the engine.

## Branches and tags

- `origin` is https://github.com/aruru-project/pi; `upstream` is https://github.com/earendil-works/pi.
- `main` mirrors upstream and carries no Dock changes.
- [`dock/engine`](https://github.com/aruru-project/pi/tree/dock/engine) is the development branch. It started at `dock-v1.9.0-dock.1` (`dc114d849`), based on upstream `v1.9.0`. The base tag records provenance. The first release with both session modes is `1.9.0-dock.2`. Native Persistent and attributed Work messages start in `1.9.0-dock.3`. Since `1.9.0-dock.4`, Dock chooses which channels and models can use each input.
- Dock releases are tagged `dock-v<version>`, never `v*`, so upstream's inherited `v*` publishing workflows cannot fire.

`dock-release.json` records the release version, Node requirement, source baseline and runtime roots. Local candidates have a `.candidate.<source hash>` suffix and are never releases. Choose a new version before publishing. Publishing does not switch Dock to the engine.

## Persistent and Work messages

### Running a long task

Both `AgentSession` and `AssistantSession` expose `session.persistent`. Read `status` for the current session, call `set(true)` or `set(false)` for an explicit selection, and observe `onChange`. An absent status means the current route is unsupported, not that the switch is off. Dock owns the command, user interface, Work permissions and process lifecycle. The engine owns the request, clock and budget. Persistent does not poll the model or start another turn after a final answer.

- The switch starts off. Enabling it saves a durable entry even before the first reply. Only the original session ID **and** file match on reopen. A branch copied to a new file, an imported copy with the same header, or a new session does not inherit it. Switching to an unsupported model clears the preference.
- Dock supplies `ModelRuntime.create({ resolveCodexInputs })`. It selects Persistent and native Work messages independently by provider and model ID. The engine does not carry a model or channel allowlist. Adding a compatible relay or model is a Dock setting, not an engine release.
- `getPersistentCapability(model)` is the picker hint. The runtime checks the selected transport and the authenticated request route. Built-in Responses adapters handle these inputs; an extension supplying its own stream must implement the corresponding wire format and honor the payload hook for Persistent. A setting cannot add protocol support to a server. With no resolver, the runtime offers neither input.
- Offering Persistent does not enable it for a session. When Dock removes support, it calls `session.persistent.modelChanged()` to turn the mode off and wake an active sleep. Restoring support does not turn it back on.
- A Persistent inference uses Codex's `reasoning.effort: "disabled"` and a request-local `clock` namespace. This is not the ordinary thinking level `off`. The saved thinking preference remains editable. Coding compaction uses it; the assistant's rolling handoff does not. Neither summary request acquires the clock. Model speed is independent.
- `clock.curr_time` reads UTC. `clock.sleep` waits up to 12 hours per call and wakes early on immediate input, cancellation or disabling the mode. These built-ins grant no ordinary tools, even ones with the same names. A run starts with 24 hours of budget and refreshes it on a request after 12 hours. `deadline` is the current budget boundary, not a forced shutdown. `waitingUntil` describes an active sleep. Neither survives settlement or process restart.
- Keep earlier time observations stable for WebSocket continuation. Compaction replaces the context, not the running budget. A queued new task has a new budget and cancellation signal.

### Delivering mail without changing its author

Dock authenticates and routes messages. The engine preserves their origin independently of Persistent. A `dock-work-message` custom message carries the sender and recipient separately from its editable content. The Responses serializer emits `agent_message` only for text with both addresses when the resolved route enables `agentMessage`. Otherwise it preserves the attribution in text in the normal user-input position. This is not a user instruction or a permission grant. Never infer authorship from a heading. Summaries also separate user, agent, tool and context text, including quoted lines. Use the projected content, not private delivery receipts, when replaying history.

Coding sessions take the due batch through `beforeInference` **after** any pre-request compaction. The Worker calls the engine's append function synchronously for each message. Do not acknowledge a batch as read by queuing its entries one at a time in the user's steering queue. A tool that delivered the final report may end the assignment after the tool results are saved; a new input is a separate reason to run. The assistant uses `arrive` for normal input and `recordUnanswered` to retain arrivals while resources are reloading. Taking back user drafts must leave Work messages intact.

The offline regression tests in `packages/coding-agent/test/persistent.test.ts` and `assistant-session.test.ts` use scripted transports. Never add live model calls or account credentials to these tests or to release checks.

## What we change

These engine policies remain in addition to the two session modes:

1. **Editable default prompt prose.** Dock's system templates edit five parts of the default prompt; Pi still builds the tool list, rules, docs paths, project context, skills and cwd, and still leaves hidden tools out of the list and rules. A resolver also lets Dock choose the prompt source explicitly.
2. **Thinking preference on model switch.** `setModel(model, { preserveThinkingLevel: true })` keeps the current thinking level.
3. **Extension model settings.** With `extensionModelMutationPolicy: "legacy-defaults"`, `pi.setModel` and `pi.setThinkingLevel` save defaults as Pi 0.84 did, for existing extensions.
4. **Default compaction prompts.** `getCompactionPromptTemplates()` lets Dock show what compaction asks for. It is read-only.
5. **Cache warming off by default.** Warming sends paid requests, so it runs only after the user sets `cacheWarming` to `"streaming"` or `"idle"` in global settings. The default lives in `settings-defaults.ts`, which also feeds the published settings JSON Schema.
6. **Model configuration and credentials from another process** (since `1.3.0-dock.2`). `ModelRuntime.create({ owner })` takes `models.json`, the stored catalogs and every credential from an owner, such as Dock's Main serving several machines; the runtime still sends and handles its own requests, and only the owner refreshes subscriptions. Every credential read goes through `getAuth`, so `ModelRegistry`'s entries for extensions use the owner too. Providers that only the runtime's extensions define keep their own credentials. The change is in `model-runtime-owner.ts`, `model-runtime.ts`, `model-config.ts` (`fromContent`), `models-store.ts` (`replace`) and `provider-composer.ts` (`resolveExtensionHeaders`); `FileModelsStore` is exported. The earlier design on `dock/1.3.0` was reverted.
7. **A re-dated pi.dev catalog is used** (since `1.3.0-dock.3`). Pi uses a saved pi.dev catalog only when it is dated after the built-in model list. When pi.dev answers a refresh with "not modified", Pi now takes the date from that answer. Before, the saved copy kept its old date, so a catalog saved before the built-in list was generated stayed ignored until pi.dev changed its content, however often it was refreshed. The change is in `remote-catalog-provider.ts`.
8. **Packaging tools** in `scripts/` (described below). Since `1.3.0-dock.4`, they hydrate only the model snapshot pinned alongside the source, verify its SHA-256, and preserve it with the build inputs. They retain the built-in list's release-based date introduced in `1.3.0-dock.3`.
9. **Codex network-compression recovery** (since `1.3.0-dock.4`). A zstd HTTP/SSE request receiving 400 with `detail: "Bad Request"` retries the identical JSON without network compression once. A completed successful retry records that choice only for the current session. Adopting a new context summary, navigating the session tree or releasing the session clears it through `cleanupSessionResources`. The change is in `openai-codex-responses.ts` and `agent-session.ts`; callers managing their own summaries, such as Dock's assistant, clear resources after adopting them too.

Cache warming is off and Codex encoding recovery applies by default.

## Building a package

On Node 24, from this repository:

```sh
npm ci --ignore-scripts
NODE_USE_ENV_PROXY=1 node scripts/build-dock-package.mjs --candidate --out /new/directory/outside/the/repo
```

Leave out `--candidate` for a release; a release build refuses uncommitted source. A candidate allows it and gets the version `<version>.candidate.<source hash>`. Candidates are for testing only and are never published.

**Built-in model list.** Source, dependency locks and `nix/model-catalog.json` form one versioned set of build inputs. Upstream's release/Nix flow pins the catalog in that file; the Dock producer reads its immutable revision, verifies its SHA-256 and uses upstream's hydrator before building. It replaces generated working-directory data rather than trusting it. It does not discover the latest catalog or change the pin. The download uses no credentials and calls no model; behind a proxy, set `NODE_USE_ENV_PROXY=1`.

For an already downloaded snapshot, add `--model-catalog /path/to/model-catalog.json`. The producer applies the same hash verification and needs no model-catalog network access. The snapshot is saved as `inputs/model-catalog.json` in the output. For a fresh source checkout, this prepares the matching model data for `npm run check` too. Do not use `hydrate:model-data` to prepare checks or releases of a fixed fork: that command discovers live data, which can disagree with this source's model-dependent types and tests.

**The list's date.** Pi prefers an owner-saved pi.dev catalog only when it is newer than the built-in list. The producer dates the built-in snapshot at the upstream release commit, not at build time, preserving the behavior fixed in `1.3.0-dock.3`. The manifest records the pinned revision, `generatedAt` and the generated-data manifest checksum. Runtime catalog refresh remains independent; it does not update build inputs.

The build:

1. Checks that the source descends from the upstream tag and records a fingerprint and patch of the source.
2. Verifies and hydrates the pinned model snapshot, then builds everything from source with upstream's `build:offline`.
3. Packs the runtime packages that the SDK and TUI actually depend on, found from their manifests. For the 1.9.0 baseline that is pi-telemetry, pi-schema, pi-ai, pi-agent-core, pi-codemode, pi-mcp, pi-tui and pi-coding-agent. All get one version, Node 24 as the engine, our repository, and Pi dependencies that point at our release URLs instead of upstream's exact versions. pi-tui's prebuilt native helpers come from the tagged upstream source as they are.
4. Installs the packages into a separate test project and checks one copy of each, the shared version and provenance, the lockfile entries, and that the SDK and the TUI it uses are the same files. Since 1.0 upstream publishes no `npm-shrinkwrap.json`, so the test install starts from upstream's installer lock (`packages/coding-agent/install-lock`), which the build first checks is current.
5. Runs a smoke test: SDK and TUI import, the editable prompt and resolver, tool changes, compaction prompts, cache warming off, a pi.dev catalog saved after the upstream release in use, the thinking preference on model switch, and `pi --version`. No model request is sent.

Keep from the output: every `.tgz`, `manifest.json`, `SHA256SUMS`, `inputs/source.patch` and `inputs/model-catalog.json`. `consumer/` shows the test install. `raw/`, `stage/` and `home/` are scratch. Each package also contains `dock-provenance.json`; pi-coding-agent carries this file as `docs/dock-maintenance.md`.

The test install uses the local files in place of the release URLs. It shows that the packages work together. It does not show that a normal npm install from GitHub works; that is checked after publishing.

## Publishing (owner approval required)

Use the Dock producer above, not the upstream `main` release flow in `.pi/skills/release.md`. Dock publishes GitHub release assets, not upstream npm packages, standalone binaries or catalog updates.

1. Build a release from clean, reviewed source.
2. Check the fork's GitHub Actions settings, then publish all `.tgz` files, `manifest.json`, `SHA256SUMS` and the archived `model-catalog.json` as one release under `dock-v<version>`. Turn on release immutability and never replace a published asset.
3. Check the published release with a normal npm install from the real URLs:

```sh
node scripts/verify-dock-release.mjs --manifest /path/to/manifest.json --out /new/directory
```

It installs the SDK and TUI with plain `npm install`, then `npm ci` from the generated lock, and checks versions, sources, integrity and imports both times. Third-party versions that differ from the build's installer lock are listed, not rejected; run it from this repository so it can read that lock at the release commit. It does not rebuild from source or check release immutability.

## Using it in Dock

Dock points its SDK and TUI dependencies at the release assets, lets npm generate its own lockfile, and assembles Linux and Windows with `npm ci`. Dock's build and install never compile or patch Pi; a Dock-only change reuses the same Pi release. To roll back, restore the previous release and Dock lockfile; Pi settings and sessions are left alone.

## Taking upstream changes

Review upstream for security fixes, defects and useful features. Port selected changes onto the engine branch, not the engine onto each new upstream tag. Keep source, dependency locks and the catalog snapshot consistent. Build and validate a candidate before adoption. Prefer a direct engine change to patching compiled code in an extension. A future change of baseline must be an explicit decision.
