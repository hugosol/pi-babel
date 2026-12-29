# Pi-Babel

**Different harnesses. Shared semantics.**

When people built the Tower of Babel, they spoke a common language.

Pi-Babel brings that idea to the Pi ecosystem, providing shared semantics across independently
evolving harnesses such as Pi, OMP, and Pi Durable.

## What the harnesses share

Extensions define behavior once in terms of the [semantic extension framework](framework/README.md).
[Adapters](adapters) map that behavior to each harness's native API. For example, Pi and OMP
can register a tool differently while the extension gives that tool the same meaning.

Pi (`pi`) and OMP (`oh-my-pi`) support interactive extensions such as `codebase-tools`,
`connect-argo`, and `model-cost`. Pi Durable (`pi-durable`) shares Tool and Prompt semantics
for [durable workflows](extensions/durable-workflow/README.md). It also supports
[manual codebase-tools for serial input](extensions/codebase-tools/README.md#pi-durable).
Its adapter does not provide the full interactive Session, Round, or Provider capabilities.

## Extension layout

The shared source lives under [`framework/`](framework). Each interactive adapter keeps
`index.ts` as its public assembly entry and top-level `port.ts` as private binding assembly.
Mappings follow their actual contract source: `native/` for harness mechanisms,
Pi's `thirdParty/pi-subagents/` for that provider's protocols, and Pi's `mixture/` only for necessary
cross-source interpretation. OMP uses its own native contracts and the selected installation's available
Viewed-session facts, without empty third-party or mixture groups. Complete protocols stay together;
there are no generic `internal/` groups, forwarding compatibility paths or mandatory upstream mirrors.
The [adapter navigation](framework/docs/framework-capabilities.md#adapter-implementation-navigation)
locates capability mappings, source-owned types and loader support. Consumers use only the public
assembly entries; source organization does not change their types or binding usage.
Extensions import the shared framework source directly; `omp` discovers the thin
entrypoints under [`entrypoints/omp/`](entrypoints/omp), which in turn use the implementations under
[`extensions/`](extensions). Extensions with two startup modes also have per-extension automatic
entrypoints under [`entrypoints/omp-auto/`](entrypoints/omp-auto) and
[`entrypoints/pi-auto/`](entrypoints/pi-auto); the entrypoint the host loads is the mode choice, so
load one mode per extension and never both. [codebase-tools](extensions/codebase-tools/README.md#startup-modes)
and [connect-argo](extensions/connect-argo/README.md#startup-modes) state the launch commands, each
mode's initial choice, and the difference between loading, a startup target and actual State. The
architecture decision is [ADR 0002](docs/adr/0002-semantic-extension-framework.md).

Formal harness support is distinct from the locally installed version selected for checks.
The authoritative supported combinations, evidence limits and promotion rules live in
[`framework/docs/harness-support.md`](framework/docs/harness-support.md).

OMP interactive `session_ready` is an invitation to attempt input. The adapter emits it on the next
event-loop task after a session start, only while the same owner and session remain active. It does
not inspect private editor state or guarantee that startup hooks and modal dialogs have finished.
Hosts retain their input-blocking checks and retry only explicitly rejected, unwritten submissions.

## Quick start

Use Bun **1.4.4** for repository checks, as selected by `package.json`. This test runtime
is separate from the historical support baseline; see the
[testing conventions](docs/agents/testing.md#test-runtime).

```bash
bun install --frozen-lockfile # once per checkout/worktree
bun run typecheck
bun run test:framework      # framework capabilities C1–C15 (the upgrade alarm)
bun run test:codebase-tools # extension behavior (permanent)
bun run test:dock        # local installed OMP acceptance, four isolated files at a time
bun run test:dock:serial # the same dock serially, for diagnosing shared state or constrained machines
```

[`bunfig.toml`](bunfig.toml) enables Bun's isolated linker and
[global virtual store](https://bun.com/docs/pm/global-store). Each checkout keeps its own
`node_modules` link tree; eligible packages with the same resolved dependency graph share
entries under the user's Bun cache. Run the install command above in each new worktree;
do not link its entire `node_modules` to another checkout. Packages that cannot safely be
shared remain project-local.

No machine-specific cache path is committed. To choose one, set `BUN_INSTALL_CACHE_DIR`
consistently for the participating worktrees. Treat shared package contents as read-only:
`bun pm cache rm` also removes the global store and breaks its consumers until each runs
`bun install` again. Standalone temporary deployments must still explicitly provide their
runtime dependencies; this setting does not make packages discoverable from arbitrary paths.

Real-session suites use the locally installed harness (`OMP_CLI` / `PI_CLI`, otherwise local
resolution); they never install, upgrade or patch it. Session state and configuration remain
isolated from normal usage. Complete OMP dock acceptance records its highest passed version
and source/environment evidence in `framework/docs/omp-acceptance.json`; partial or failed
runs do not promote that record. `bun run test` runs the whole test tree.

## Rust Suite for OMP

[Use the Rust Suite](rust-suite/README.md) for Rust routing, documentation research, reviews and versioned project skills. Select `rust-omp` in Pi-Argonauts. It does not use pstack role settings or require Claude Code.

## Fixed Pi Suite integration

[`pi-suite`](extensions/pi-suite/README.md) is the Pi-only fixed extension for launch-owned
Suite MCP additions and explicit codemode `on`/`only`. Its public entry is
[`entrypoints/pi/pi-suite.ts`](entrypoints/pi/pi-suite.ts); the runbook defines the
factory-time `--pi-suite-config` public flag channel and native builtin loading obligations. Without
that channel it leaves native behavior unchanged. This integration does not redirect native
agent state or replace Pi's MCP manager.

## Contexts

This repository is a multi-context project: the framework and each extension own their own domain
vocabulary and operator documentation. [`GLOSSARY-MAP.md`](GLOSSARY-MAP.md) points at each context's
glossary.

| Context | Where | Docs |
| --- | --- | --- |
| Semantic extension framework | [`framework/`](framework) | [`framework/README.md`](framework/README.md) · [`framework/GLOSSARY.md`](framework/GLOSSARY.md) |
| connect-argo | [`extensions/connect-argo/`](extensions/connect-argo) | [`extensions/connect-argo/README.md`](extensions/connect-argo/README.md) · [`extensions/connect-argo/GLOSSARY.md`](extensions/connect-argo/GLOSSARY.md) |
| codeBaseTools | [`extensions/codebase-tools/`](extensions/codebase-tools) | [`extensions/codebase-tools/README.md`](extensions/codebase-tools/README.md) · [`extensions/codebase-tools/GLOSSARY.md`](extensions/codebase-tools/GLOSSARY.md) |
| modelCost | [`extensions/model-cost/`](extensions/model-cost) | [`extensions/model-cost/README.md`](extensions/model-cost/README.md) · [`extensions/model-cost/GLOSSARY.md`](extensions/model-cost/GLOSSARY.md) |
| Workflow Agent / node-agent | [`extensions/workflow-agent/`](extensions/workflow-agent) | [`extensions/workflow-agent/README.md`](extensions/workflow-agent/README.md) · [`extensions/workflow-agent/GLOSSARY.md`](extensions/workflow-agent/GLOSSARY.md) |

## Documentation by audience

Start with the repository-wide [documentation map](DOCS-MAP.md) for audience guides, verification topics, extension documentation and architecture references. The [framework documentation map](framework/docs/README.md) provides the detailed framework reading paths. Choose a role first:

| Audience | Start here | What it answers |
| --- | --- | --- |
| Extension developer | [Extension development map](framework/docs/extension-development-map.md) | How to find framework interfaces and capabilities; where extension logic belongs, using model-cost as the layering example |
| Harness integrator | [Harness / adapter integration](framework/docs/harness-integration.md) | How to compare native behavior with framework semantics and implement the adapter |
| Framework maintainer | [Layering and inspectability principles](framework/docs/capability-interface-architecture.md) | Dependency direction, deep capability interfaces, and keeping framework/adapter authoring statically inspectable |

Two independent verification topics have their own authoritative runbooks:

- [Integration check](framework/docs/integration-check.md): statically scan a developed extension and compare its framework-mediated demand with a target adapter's implementation and wiring. This is not a harness behavior or version test.
- [Harness version verification](framework/docs/harness-support.md#version-verification): scripts, scope and evidence for an exact harness version's required behavior. Passing checks does not automatically promote support status.

### Reference and evidence index

The table below locates supporting references and evidence; role-specific reading order and document ownership stay in the central map.

| Document | What it is | Read it when |
| --- | --- | --- |
| [`framework/docs/extension-development-map.md`](framework/docs/extension-development-map.md) | Long-lived principles for extension layering and finding existing framework capabilities; a Chinese guide, not an API or implementation inventory. | You are adding or changing an extension and deciding where its responsibilities belong. |
| [`framework/README.md`](framework/README.md) | The framework's layout and execution entry, with the framework suite and human acceptance index; version verification links to the central harness-support runbook. | You are working on framework code or upgrading the supported harness. |
| [`framework/docs/harness-support.md`](framework/docs/harness-support.md) | **Authority** for harness version compatibility: the four-state support record (`verified-supported` / `verified-unlisted` / `unverified` / `unsupported`), its evidence and conditions, the provider-path role evidence, and the long-term upgrade standard and its triggers. | You need to know what is supported, what is not, and how a version becomes supported. |
| [`framework/docs/harness-baseline.json`](framework/docs/harness-baseline.json) | Historical first-release baseline: revision anchor, acceptance artifact and dependency lockfiles. It does not select the current test executable. | You need the machine-checkable correspondence behind the supported row; refresh it after a deliberate dependency or version change. |
| [`framework/docs/framework-capabilities.md`](framework/docs/framework-capabilities.md) | Index of the framework's public authoring surface: what every `defineExtension` / `ompAdapter` parameter means, each symbol cited to source. | You are writing or reading framework code and need to find an entry point. |
| [`docs/adr/0002-semantic-extension-framework.md`](docs/adr/0002-semantic-extension-framework.md) | The architecture decision for the semantic extension framework. | You are changing the framework's shape or asking why it is built this way. |
| [`framework/docs/capability-interface-architecture.md`](framework/docs/capability-interface-architecture.md) | Layering decisions and unresolved architecture questions. | You are changing capability ownership or evaluating an unsupported requirement. |
| [`GLOSSARY-MAP.md`](GLOSSARY-MAP.md) | The multi-context domain vocabulary map: points at one `GLOSSARY.md` per context. | You are naming things in code, tests or docs. |
| [`AGENTS.md`](AGENTS.md) | Repository working agreement for agents. | You are an agent starting work here. |
| [`tests/framework/`](tests/framework) | The framework capability suite (C1–C15). The upgrade regression alarm. | You changed the framework, or you are verifying a candidate version. |
| [`tests/codebase-tools/`](tests/codebase-tools) | The codeBaseTools extension behavior suite; real-host scenarios use the selected local installation. | You changed the extension. |
| [`tests/connect-argo/`](tests/connect-argo) | The connect-argo extension suite: registration lifecycle, session switch, failure budget and the panel interop. | You changed connect-argo. |
| [`tests/harness-dock/`](tests/harness-dock) | The shared dock (local installed harness, isolated controlled session, capture) and its self-test. | You are writing a test that drives a real session. |
| [`scripts/omp-dock-tests.ts`](scripts/omp-dock-tests.ts) | Local installed OMP acceptance with shared Pi/OMP version floors, complete test-report checks and scoped source/environment evidence. | You are verifying the developer-selected installed harness. |
| [`scripts/capture-codex-outbound.ts`](scripts/capture-codex-outbound.ts) | Prepared layer-2 capture of a real `openai-codex` round trip; needs a human-supplied credential. | You are recording the real-credential role evidence. |
| [`scripts/pi-provider-account-read.ts`](scripts/pi-provider-account-read.ts) | The real account-side reading for the pi migration: runs the loaded extension on the real host against a real provider account and publishes a desensitized, timestamped reading beside what the host drew. Reads the machine's own credential, prints it only as a fingerprint, makes no model request, and reports a missing credential as a blocker. | You are recording or replaying the account-side acceptance evidence. |

The durable documentation is self-contained: migration decisions, constraints, support status,
test guidance and acceptance requirements live in the per-extension READMEs, framework documents
and ADRs rather than depending on working tickets or external archives. One-off development
evidence, acceptance observations and test execution records belong under the corresponding
feature's `.scratch/<feature>/evidence/` directory; these disposable records are not prerequisites
for understanding or operating the project. The extension READMEs preserve prepared
human-acceptance expectations and verification limits; context terminology is indexed by
[`GLOSSARY-MAP.md`](GLOSSARY-MAP.md). Archiving a planning record does not establish that its
implementation, human acceptance or production cutover has completed.

## Human acceptance and cutover

The automated suites (`bun test`) prove the consumer-visible behavior at seams that do not need a
person. Four things are human-only, and this repository does **not** claim any of them yet — they are
recorded as `unverified` in
[`framework/docs/harness-support.md`](framework/docs/harness-support.md) until a human
runs them: H1 (interactive TUI acceptance, codebase-tools), H2 (`openai-codex` layer-2 capture), H3
(permanent cutover, once per migrated extension) and H4 (replace the supported version). The H-index,
the isolation rule and every runbook live in
[`framework/README.md#human-acceptance-and-cutover`](framework/README.md#human-acceptance-and-cutover);
the per-extension runbooks are in each extension's own README.
