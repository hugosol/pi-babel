# Test tiers

## Test runtime

Run repository checks with Bun **1.4.4**, selected by `packageManager` in the root
`package.json`. The dock checks the executing Bun against that declaration.
`framework/docs/harness-baseline.json` retains the historical acceptance environment
(Bun 1.4.2); it is not the current test-runtime selector. Changing the test runtime
does not promote a new harness/provider support combination. If TypeScript 7
reports its platform package missing despite an existing install, restore the
lockfile-pinned optional dependency with `bun install --frozen-lockfile --force`;
do not substitute another compiler or change the typecheck entrypoint.

Use the smallest relevant scope while iterating; broaden it at ticket completion and final integration. Explicit task acceptance requirements take precedence over these defaults. Tests supplement, rather than replace, exercising the changed behavior through its smoke or real-host observation seam.

## Select a tier

| Stage | Run | Completion evidence |
| --- | --- | --- |
| Iteration: implementation, debugging, or expectation changes | Affected test files (`bun test <test-file>`). Run `bun run typecheck` after TypeScript changes, including test/support code. | The affected behavior is observed; record failures before broadening the run. |
| Ticket completion | The owning test partition (`bun test <test-directory>`), plus affected consumers of changed shared APIs/behavior. For harness-facing changes, include the corresponding real-host dock files. Run `bun run typecheck` for TypeScript changes. | Each acceptance criterion has evidence or an explicit verification limit; focused green is not a claim of full-repository green. |
| Final integration: assembled changes or independent acceptance | `bun run typecheck` and `bun run test`, plus any smoke/candidate verification explicitly required by the task. | Record the commands, exit statuses, failures, and the source/environment state to which the results apply. |

For framework-mediated adapter completeness, use the [static integration check](../../framework/docs/integration-check.md); it does not run behavior tests. For an exact harness version's functional evidence, choose scripts from [harness version verification](../../framework/docs/harness-support.md#version-verification). These are separate checks, and neither automatically changes support status.

Read `package.json` for existing script names. Use a direct test-directory command when a partition has no named script. Select consumers from the changed contract/callers, not just the directory being edited. If impact remains uncertain, broaden the scope. Documentation-only changes need link/example checks, not a default full test run.

## Full-repository entrypoint

Use `bun run test` for full-repository regression: the package script owns the repository's test scheduling and isolation policy. It runs the complete discovered suite with at most four parallel files, matching the real-host dock worker bound; this limits simultaneous native processes without changing test deadlines or excluding cases. Keep `bun test <file-or-directory>` for focused validation; bare `bun test` bypasses the full-suite policy.

The full-repository and dock scripts, including their serial variants, remove inherited `PI_ARGONAUTS_LAUNCH_ID`, `PI_ARGONAUTS_LAUNCH_TARGET_ID`, and `PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT` from the test process. They preserve paired backend paths. Direct `bun test` commands bypass this isolation. When running focused tests from a managed session, clear those three variables for the test command only.

The canonical full-suite script bounds execution to four workers. This changes scheduling only: keep every case, assertion, and deadline, and retain earlier failed runs rather than treating a later pass as a retry of a business decision.

For explicitly serial full-repository diagnosis, use `bun run test:serial`. Record why serial execution was needed and label that result as diagnostic rather than a replacement for the canonical full-suite run. Do not add retries or relax deadlines to make a parallel run pass.

## Baseline dependencies in isolated worktrees

The frozen harness baseline records the sibling harness anchor checkout. When a temporary worktree does not share those siblings, set `OMP_BASELINE_RECORD_ROOT` to the original toolkit repository root so the recorded cross-repository paths resolve beside it. This changes only dependency path resolution: the toolkit source, installed harness, own lockfile, deployments and test data still come from the worktree. Absolute recorded paths remain unchanged; historical revision and dependency-lock checks remain separate from local installed-version acceptance. Do not repin the baseline or skip these checks to accommodate a worktree layout.

## OMP acceptance versions

OMP dock checks use `OMP_CLI` when explicitly set, otherwise the locally resolved installed OMP. They never install, upgrade or patch a harness, and do not scan installations for the highest version. Session state, configuration and captures remain isolated from normal developer sessions.

`bun run test:dock` and `bun run test:dock:serial` own complete dock acceptance. They share Pi's strict SemVer floor and source/environment evidence policy, with results in `framework/docs/omp-acceptance.json`. Only a complete successful scope on unchanged source can publish; filtered runs, skips, failures and blocked environments do not. `bun run test` and `bun run test:serial` use the same policy for the separate `full-repository` scope; they do not silently promote the narrower `dock` record. A focused `bun test <file>` is diagnostic, not complete scope acceptance. Historical `harness-baseline.json` is not the current executable selector or an instruction to install 18.5.0.

Old host-patch artifact checks are retired. Keep independent extension behavior assertions on the actual installation; missing behavior must fail visibly rather than be supplied by a patched substitute.

## Pi acceptance versions

For a script/shim CLI, `PI_NODE` selects an already installed Node executable and `PI_CLI` selects the already installed Pi CLI. These public overrides do not change global PATH or install a runtime; select a Node version satisfying that package's `engines.node` and record both paths and versions. Windows Node 23+ has a reported native exit race ([nodejs/node#56645](https://github.com/nodejs/node/issues/56645)) with `UV_HANDLE_CLOSING` in `src\\win\\async.c`; Node 22.19.0 is an explicitly exercised alternative for the Pi lifecycle checks when Node 24.18.0 exits with that assertion. Retain the failing exit and check an explicitly selected, already installed supported runtime. Do not suppress the exit, retry the model, change assertions/deadlines, or call a serial diagnostic a canonical full-suite pass. Another runtime's pass does not fix the original runtime or promote overall support. `PI_NODE` is a dock setting; it does not select the runtime of a business Agent launched separately by Pi-Argonauts. Keep disposable TEMP/TMP storage invocation-owned; a different volume may be selected explicitly when the system volume cannot sustain isolated native stores.

Pi native acceptance and smoke entrypoints use the locally selected CLI (`--pi` where offered, `PI_CLI`, otherwise existing local resolution), not a historical exact-version default. The shared policy rejects versions below the highest passed version for that scope in `framework/docs/pi-acceptance.json`; ordering is strict SemVer, not string ordering. Complete passed scopes update their version and source/environment evidence automatically. Filtered native tests, partial smoke modes, failed or blocked runs do not promote a complete scope. Keep source unchanged during acceptance: a changed source digest refuses publication. See [Pi acceptance scopes and commands](../../framework/docs/harness-support.md#commands-and-acceptance-scopes). These checks do not install a version, change normal startup, or alter OMP's fixed baseline. Historical captures remain fixtures, not a requirement to install their original Pi version.

The shipped `framework/config.yaml` selects `../node_modules/pi-subagents`, resolved relative to that configuration file, so checks use the dependency pinned by this checkout's manifest and lockfile rather than a developer's global agent directory. An explicit missing package remains an error; this is not fallback or an instruction to install another version. Isolated deployments must copy the declared runtime dependencies with the shipped source/configuration. Keep `PI_CLI`, `PI_NODE`, paired backend paths and build artifacts explicit and stable before a canonical run; missing CLI/configured packages are environment failures, not evidence that an unrelated lifecycle case passed.

## Local provider fixture ports

The shared capture provider binds numeric loopback in the IANA dynamic range
49152–65535: Bun's `port: 0` may choose a low port rejected by an installed
Node host's Fetch implementation before HTTP reaches the fixture. Only actual
`EADDRINUSE` bind collisions are reallocated (at most 32 attempts), before a
session or business request starts; provider requests are never retried by this
allocation policy.

## Historical compatibility fixtures

`tests/framework/fixtures/pi-history/` preserves the Pi 1.4.0 restart and selected-switch JSONL captures originally committed in `68030a9` under the adapter migration baseline artifacts. The native-consumer compatibility tests read these frozen captures directly; do not replace them with output generated by the current adapter or move required fixtures into temporary `.scratch` materials.

Shutdown dock checks must own and await any pending prompt outcome. Stopping a dock session cancels its outstanding frame waiters; do not leave an unobserved prompt to time out during a later test. On Windows, the pstack role lifecycle dock waits for delete sharing on its owned OMP daemon database and SQLite sidecars, then checks the working directory, fixture root, and remaining artifacts before removing the fixture once. A released working-directory handle does not establish that the detached daemon released its database after the RPC parents exited. Do not substitute retries of directory removal for these observations.

Real-backend workflow assertions preserve the backend's wire representation: a successful
input-preparation response uses `historyError: null`, not an omitted field. Role-input
boundary checks observe separation of fixed/work input and extension guidance; they do
not require obsolete wording from an earlier guide revision.

Real-backend workflow fixtures register Docks with explicit stable IDs (`{ id, path }`).
Map nodes and Run requests refer to those IDs, not filesystem paths; controlled Herdr
cwd/identity observations continue to use the actual owned directories. Keep manager
and node IDs distinct when their directories differ.

For real-backend persistence failure checks, block the destination record path in the test-owned storage (for example, with a directory), then remove the blocker before explicit recovery. Do not depend on a fixed `.tmp` filename: the paired backend may select unique temporary files for atomic publication.

Use `bun test tests/workflow-agent/native-workflow.test.ts` for pi-durable Map management, nested handoffs, and chief behavior. Use `tests/harness-dock/native-node-report.test.ts` for the installed Pi and OMP node report tools with a controlled HTTP peer. A controlled provider does not prove real-model behavior.

## Agent identity and transport

Use Bun 1.4.4 and installed launchers only. `bun test tests/harness-dock/connect-argo-lifecycle.test.ts`
drives real OMP new, branch, and switch hooks, plus an authenticated node report before and after
transfer. `bun test tests/harness-dock/session-ready.test.ts -t 'installed Pi releases managed admission before registering the replacement native runtime'`
drives the actual Pi TUI, with both Connect Argo wrappers loaded. The Pi case checks one managed
registration, release and new authority across `/new`, and explicit fresh admission after off. Both use loopback peers and
controlled providers. They do not exercise real model behavior or backend role policy.

Role-only docks use explicit controlled credentials when testing a controlled HTTP peer. Paired
backend fixtures read credentials from the invocation-owned Herdr fixture receipt. Do not include
`agent-registrations.jsonl`, raw authorization headers, or register tokens in evidence exports.

## Chief Task delivery acceptance

`bun test tests/harness-dock/native-chief-report.test.ts` exercises the installed Pi and OMP `approve_and_report` tool, manual approval, automatic delivery, and completed execution readback. It uses a controlled provider and HTTP peer and does not establish real-model behavior. Chief delegation and report receipt are tested through `tests/workflow-agent/native-workflow.test.ts` in pi-durable.

`bun test tests/harness-dock/chief-report-backend-faults.test.ts` checks both dispatch choices against the paired backend. The test blocks the report journal, retries with the saved approval, and drops the reply after the controlled chief refuses notification. It verifies one saved report and one notification attempt. The automatic case checks a managed close and revoked access. The manual case checks the original completion receipt. Set `CHIEF_REPORTS_EVIDENCE_DIR` to an invocation-owned directory to retain the results. Set `PI_ARGONAUTS_REPO` and an independent absolute `CARGO_TARGET_DIR` with `safe_shutdown_shell` and `herdr-fixture` built in debug mode. Do not use the production backend for dock regression.

## Native node approval/report acceptance

In `pi-argonauts-tester`, use `python run.py --pi-argonauts-worktree "$BOT" accept-node-approval-report`
for isolated dual-host approval and report acceptance. Set `$BOT` to the absolute
`pi-argonauts` worktree path. Supply the Pi-Babel worktree, the production backend from `$BOT`, explicit installation paths, a new
evidence directory, and the explicit model configuration
`{"mode":"controlled","scope":"ticket-10-native-mechanics"}`. Controlled choices
exercise the installed hosts and shipped tools, not real-model business judgment.
For the sender and free node-report docks, paired regression uses the current safe shutdown shell and
`PI_ARGONAUTS_METADATA` names the worktree's `meta-data/task-options.toml`.

`scripts/node-approval-concurrent.ts` is an acceptance-only caller, not a product
CLI: the paired runner supplies its owned JSON configuration. It uses the
installed host's public `switch_session` on an exact copy of that invocation's
native history, starts in that history's actual owned cwd (OMP RPC refuses a
cross-cwd switch), verifies the switch was not cancelled and the recovered public Session identity, then opens a
fresh manual Agent. The shipped zero-argument approve tool must receive HTTP 403
`node-unassociated` from `/api/workflow/node/context`. The independent caller must not
submit `/api/workflow/node/approve`. Same-credential approval concurrency is checked at the
backend seam, not by reusing a token across native processes. Both actual histories, RPC frames, receipt/error,
external effects and process exits are retained. No host is installed, no
identity is fabricated and no backend response is substituted. Native TUI Yes
selection and the exact node question remain separately observed in both hosts.
Keep the existing quiet-window policy for this cross-repository runner as well.

## Native approval lifecycle acceptance

In `pi-argonauts-tester`, use `python run.py --pi-argonauts-worktree "$BOT" accept-node-approval-lifecycle`.
Set `$BOT` to the absolute `pi-argonauts` worktree path. Supply the Pi-Babel worktree, the current production build, isolated
host paths, authorized model configuration and a new evidence directory. The
Codex wrapper's `--scenario node-approval-lifecycle` requires explicitly
authorized readonly authentication; never copy credentials or retry decisions.

This acceptance covers persistence, nested automatic/manual approval, process
restoration and backend restart. It must observe real native confirmation,
Session identity, backend effects and explicit parent completion. Controlled
identity-fault checks use `scripts/node-approval-identity-fault.ts` and prove only
identity rejection or stripping, not model judgment. For the execution side,
run `native-node-report.test.ts` and `node-report-contract.test.ts`. For the
manager side, run `tests/workflow-agent/native-workflow.test.ts`.

Use the paired safe shutdown shell and worktree metadata for regression, not the
business backend. Set `OMP_BASELINE_RECORD_ROOT` when relocating baseline
references. The runner owns its observation gates and timing budgets; do not
replace them with sleeps, prompt wording, fabricated identities or HTTP-filled
success. Registration does not establish turn completion. Decode only matching
native execution receipts with their original payload; tool help is not an
execution result.

The runner's `--cases` selection is diagnostic. Missing partitions, hosts,
authorization, failed checks or cleanup remain visible and nonzero; a subset
cannot certify complete acceptance. Reuse requires the runner's hash-bound
source/environment checks, never a later successful run that hides an earlier
failure. For deployment and approval recovery, use the
[workflow operations guide](../../extensions/workflow-agent/OPERATIONS.md).

## Store disposable results

Save run-specific evidence, acceptance results, rehearsal records, and test logs under `.scratch/<feature>/evidence/`, using a separate directory per run. Remove them with the feature's scratch materials after development. Long-lived documentation owns reproducible commands, contracts, support boundaries, and operating instructions; it must remain usable after those records are deleted and must not link to or cite them. Keep required test fixtures with the tests, not in scratch storage.

## Keep runs attributable

For coordinated file writes, seeing the expected published document does not mean the writer has released its lock. Tests that compare settled directory contents must also observe lock cleanup before taking the baseline; do not snapshot transient write resources or compensate by extending deadlines. Observe actual filesystem publication for asynchronous persistence assertions instead of assuming a fixed number of immediate turns is enough for disk I/O; keep the test's existing deadline and release observers on completion or teardown. When provider requests follow asynchronous disk initialization, await the fixture's actual request-arrival promise rather than spending a fixed count of immediate turns before the requests can begin. Late-register receipt checks distinguish registration state reports from legitimate round-edge reports before disconnect: observe the registration reason, then snapshot the state pushes at confirmed disconnect and require no new pushes after releasing the stale receipt. Apply the same publication boundary to accounting, terminal-round restoration, and runtime-gap assertions so an unfinished write cannot leak into the next case's storage root. With fake timers, publication observers must wait for lock cleanup before advancing into the next Round; bound operator-action waits with a monotonic real clock, not a captured `Date.now` that another test file may already have faked.

A connected notice or rendered marker does not establish that the panel has received the asynchronous initial state request. Connect-argo startup checks must observe that request within the existing bounded wait before asserting its count; do not infer remote publication from local presentation.

Held-response disconnect and heartbeat follow-up cases must first establish a successful registration. Use the shipped request budget for that healthy setup and hold only the unregister or heartbeat answer beyond it; reserve deliberately tight setup budgets for registration-timeout cases. Fail explicitly if setup did not arm the session, rather than treating a failed registration as evidence about follow-up requests or waiting for a disconnect notification that an unconnected session never emits. Keep the existing test deadline. For an already-begun write crossing a close-out deadline, establish the real lock-held update before starting disposal; filesystem setup latency must not stand in for the behavior under that deadline.
1. Complete focused runs and any fault injection; restore injected changes before starting final regression.
2. Run expensive suites sequentially in a shared working tree. Agree on a quiet window with peers for real-host or full-repository runs. Inside one run, the full-repository and dock scripts use bounded isolated Bun workers. Use the corresponding `test:serial` or `test:dock:serial` script to diagnose cross-file interference or when parallel real sessions exceed the machine's budget. This intra-run parallelism does not relax the quiet-window rule for multiple people or agents. No harness-prefix warmup is needed: the dock uses an existing installation. Treat repeated timing or cleanup failures under load as a signal to reduce or remove intra-run parallelism rather than as automatic product failures.
3. Keep tested source and fixtures unchanged until the run finishes. To continue editing, use an isolated snapshot that includes the changes under test. Treat results from a tree changed mid-run as non-final evidence.
4. When materializing isolated deployments, copy shipped source and configuration, not live `framework/.runtime` owner-access records; those records belong to source-tree sessions and may be atomically replaced during concurrent tests. For installed dependency packages, copy their contents with `cpSync(..., { recursive: true, dereference: true })`: the isolated/global-store layout uses links, and recreating those links can require Windows privileges or leave the deployment dependent on another checkout's layout.
5. Save long-run output to a run-specific log so truncated terminal output does not require another suite run just to recover failures or counts.

Reuse an earlier result only when the relevant source, fixtures, dependencies, and environment are unchanged; cite its scope and source state. Rerun after relevant changes, an unstable observation, or an explicit acceptance requirement—not just to reproduce a summary table.

When a failure matches a previously recorded one, compare the case, error signature, and applicable source/environment before citing it. Keep it visible in the result; investigate new or changed failures rather than classifying them by name alone.
