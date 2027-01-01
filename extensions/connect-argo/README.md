# connect-argo

Joins an agent session to the Pi-Argonauts panel; `/connect-argo` registers the current session,
`/connect-argo off` disconnects it. The declaration is [`definition.ts`](definition.ts), its
harness-independent logic is under [`shared-logic/`](shared-logic). Its OMP assembly is
[`harnesses/omp-assembly.ts`](harnesses/omp-assembly.ts), and its Pi assembly is
[`harnesses/pi-assembly.ts`](harnesses/pi-assembly.ts), each behind one thin entrypoint per
[startup mode](#startup-modes).

## Registration diagnostics

A reachable page does not confirm session registration. connect-argo sends registration to
`POST /api/sessions/events` and enables the connection only after a valid receipt.

Failure notices distinguish transport failure, timeout with the configured budget, invalid HTTP
configuration, cancellation, HTTP rejection, and an invalid success receipt. HTTP rejections show
the status and, for known backend codes, the code and an explanation. A 404 points to the panel
address or backend version. An invalid 2xx receipt points to an incompatible response format.
Unknown codes, response bodies, and transport error details are not displayed because they may
contain credentials. Existing occupancy, history-save, and unresolved-group notices are unchanged.

A timeout does not prove the backend rejected a report. Ordinary connections do not retry
registration. Managed launches retry transient failures within the [startup window](#managed-launch-observations).
A duplicate refusal never returns the missing credential. The extension cannot recover a token
from a launch ID, native session ID, or other public facts.

## Agent connection and native sessions

One successful registration admits one concrete native session. The backend supplies the persistent `agentId`
and a fresh token, kept only in memory and sent only through authenticated HTTP headers. The Agent
is a persistent group: its role, memo and history do not depend on which session is connected.
The panel refuses duplicate registrations of the same native session. Different native sessions
can share an Agent; only one at a time can hold a business admission. A registration reports
`data.business` based on the workflow tools actually registered for that native session, not
its Agent’s saved role. A plain panel connection never authorizes business tools.

When OMP or Pi enters another native session, connect-argo stops the old heartbeat and business
requests, ends the old admission and then requests a new one. The backend reuses an existing
assignment or resolves the new session's actual fork provenance; it never assumes that the
previously viewed session is a fork's source. A fork has no priority over a competing applicant.
Same-identity navigation does not start a new admission. Initial input, Skills, approvals and
business actions are not replayed.

`/connect-argo` is idempotent while registration is pending or connected. `/connect-argo off`
immediately stops local effects and clears authority, then sends an authenticated unregister.
Without the backend's acknowledgement, the operator is told that remote release is unconfirmed.
Ordinary dialogue can continue after off, but business tools do not send without a current
admission and remain subject to backend authorization. Reconnecting the same session reuses its
history and role with a new token. If the process quits, local effects stop and any surviving
remote row expires under the backend's policy.

## Managed launch observations

Each managed process, including Resume, receives its own `PI_ARGONAUTS_LAUNCH_ID`. Its first
main session sends a [full report](#transport-and-configuration) with `data.launch.launchId`.
The native session manager supplies the session ID and optional session file, even if the file
has not been persisted yet. The launch ID only correlates the report. The backend checks the
process ID and live target independently.

Only the framework's `session_ready` event for that owner sets `ready: true`. If it arrives
before registration, the full report includes it. Otherwise the next compact report carries it.
A valid registration receipt triggers a compact report immediately, even if readiness is still
pending. The backend needs both readiness and an authenticated compact report before it can send
initial input. A report does not prove that input reached the native session.

During managed startup, each request has up to 3 seconds. After a timeout, transport failure,
invalid receipt, HTTP 408, 429, or server error, connect-argo waits 500 ms before sending the
latest snapshot again. An explicit history-save refusal, identity conflict, or invalid credential
stops the attempt. The 30-second startup window includes requests and waits. After startup,
ordinary heartbeats continue every 10 seconds while connected. Reports never overlap or queue
intermediate states. Each new round advances the sequence even when updates coalesce.

For managed Resume, `cwd` is the new process directory, not necessarily the directory recorded
in the native file. Pi can retain the recorded directory in its extension context. If OMP
adopts that directory despite an explicit `--cwd`, the paired adapter restores the selected
runtime directory before reporting readiness. It does not move the session or rewrite its
header. If preparation fails, the session cannot claim managed admission.

The App launcher's host binding is separate from these native observations. The launcher can read
core's existing `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` inside its newly created terminal and
publish that source through its own invocation-bound receipt. The panel must match the actual
terminal, core instance, and owner process before using that endpoint. These launch events do not
supply a socket path or authorize changing an existing binding. Managed Resume always loads and
enables connect-argo. Native conversation confirmation still requires the existing identity
evidence. A host receipt does not establish native identity or readiness.

`launch_ended` withdraws the original owner's launch evidence on transfer or exit. It carries
`{sessionId,kind,data:{launchId,harness,pid,cwd,sessionFile?}}`. The extension cancels pending
retries. If a full report succeeds after transfer, it uses that receipt only to unregister the
retired admission. Exit delivery is best effort. The receiver must also verify the live owner.

The launcher sets `PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT` to the configured absolute entrypoint path.
When the launch ID is present, only the wrapper with that canonical path
binds. The selected wrapper admits the first managed startup even if its ordinary policy is manual.
A Pi replacement runtime uses the same wrapper but cannot reuse the consumed launch proof.

The first managed admission includes `data.launch: {launchId}`. The backend uses
that correlation with verified native identity, the resolved Agent and the current admission to
confirm the managed role. An explicit retry can use the same correlation while still entering
that original session; success, off or transfer retires it. A later fork, replacement session or
reconnection after off cannot reuse it. Launch observations cannot authenticate business requests
or prove that initial input was submitted.

## History and unknown provenance

A session with unknown fork provenance can be recorded without an Agent. It gains no business
authority until the backend can determine its group. Run `/connect-argo` again to re-read the
available source evidence and request admission explicitly. A storage refusal also leaves the
session disconnected; check the panel's storage before retrying. Neither outcome triggers an
automatic repeat of a registration write.

`history-interop.test.ts` exercises explicit recovery over real HTTP and isolated panel storage,
without executing any real shutdown. The shared panel helper defaults to the sibling checkout's
`backend/target/debug/examples/safe_shutdown_shell(.exe)`, built with
`cargo build --example safe_shutdown_shell --manifest-path ../pi-argonauts/backend/Cargo.toml`.
For a checkout elsewhere, set `PI_ARGONAUTS_REPO` to its absolute path,
`PI_ARGONAUTS_BINARY` to the safe example and `PI_ARGONAUTS_METADATA` to the delivered
`meta-data/task-options.toml`. The helper rejects a missing
example with build instructions and rejects a non-safe backend before sending any panel requests;
it never falls back to the production executable, whose power-off action is real. Each instance
uses its own configuration and storage, binds an ephemeral loopback port, and reads both subscription
and snapshots over dedicated `node:http` connections to that listener, independent of process-wide
Bun fetch transport. It waits for the panel's initial event-stream snapshot before handing its
endpoint to a caller. Subscription failures surface
as fixture failures rather than being silently discarded; startup failures retain the endpoint,
child exit status before cleanup, structured cause, and fully drained process output. No reconnect
or retry is added.

## Startup modes

connect-argo is assembled in one of two **startup modes**. The mode is selected statically by the
entrypoint the host loads through its ordinary `-e`/`--extension` parameter; no profile argument,
environment value or command-line switch chooses it.

| Mode | OMP entrypoint | Pi entrypoint | Policy document | What starts |
| --- | --- | --- | --- | --- |
| Manual | [`entrypoints/omp/connect-argo.ts`](../../entrypoints/omp/connect-argo.ts) | [`entrypoints/pi/connect-argo.ts`](../../entrypoints/pi/connect-argo.ts) | [`manual.yaml`](../../entrypoints/startup/manual.yaml) | nothing — `/connect-argo` arms the session |
| Automatic startup | [`entrypoints/omp-auto/connect-argo.ts`](../../entrypoints/omp-auto/connect-argo.ts) | [`entrypoints/pi-auto/connect-argo.ts`](../../entrypoints/pi-auto/connect-argo.ts) | [`auto.yaml`](../../entrypoints/startup/auto.yaml) | the same arm operation, attempted at the process's first main session start |

Each harness's two entrypoints re-export its shared assembly and use the same extension
definition; the two policy blocks select the initial choice. Both assemblies use
[`startup-modes.ts`](harnesses/startup-modes.ts), which derives each document's absolute path from its own
module location, so the mode is not affected by the working directory. Load **one** mode's
entrypoint for this extension, never both: the host adds extension sources rather than merging
them, so two modes in one process would bind the extension twice. There is no duplicate-name
detection, automatic merge or misuse warning behind that rule — the load source is the only place
the choice exists.

**The choice is per extension, and the mode owns only the startup policy.** A session may load
codebase-tools' automatic entrypoint beside connect-argo's manual one by naming each extension's
chosen file; a discovery directory contributes only the modes it contains (`entrypoints/omp` is
manual-only, `entrypoints/omp-auto` is automatic-only). The panel endpoint and request budget are
not mode-specific: both entrypoints read the same [`config.yaml`](config.yaml) once per process,
so choosing a startup mode neither duplicates nor changes the business connection parameters, and
an edit to that file still takes effect only in the next process.

Pi loads the same shared business logic through the existing public `piAdapter`. Its assembly
reads the native session id, working directory, model display name and session name, and supplies
unref'd Node heartbeat timers because Pi has no context-owned interval API. The shared registration
lifecycle cancels each timer on off or owner end; binding cleanup also clears remaining timers.
No subagent integration is requested: connect-argo controls only its own main session. Configuration
and startup-policy paths resolve from the repository location, not the process working directory.

For explicit Pi loading, select exactly one entry (replace the path with this repository's absolute
path):

```sh
pi --no-extensions -e /absolute/path/pi-babel/entrypoints/pi/connect-argo.ts
# Or automatic startup:
pi --no-extensions -e /absolute/path/pi-babel/entrypoints/pi-auto/connect-argo.ts
```

Check the structural connection with
`bun run check:integrations --extension connect-argo --adapter pi --json`.
Entry availability and a complete static check do not promote a harness support status, prove
native semantic equivalence, or deploy anything formally. Version evidence belongs to the
[host support record](../../framework/docs/harness-support.md).

**Pi verification limit:** full lifecycle parity is not established. Do not rely on RPC stdin close to unregister an armed session. Run `/connect-argo off` before closing it. See the [Pi connect-argo evidence](../../framework/docs/harness-support.md#pi-connect-argo-entrypoint-evidence) for the historical startup observation and the remaining unregister gap.

**Loading is not enabling.** An automatic startup policy starts the same registration as
`/connect-argo`. The marker stays off until the panel returns a valid registration receipt.
A final refusal leaves the extension disabled, without a heartbeat or an input receiver.

**Only a business connection waits for the panel before model input.** Native initialization
still runs for every session. Without registered chief, workflow or report tools, ordinary
conversation proceeds before registration and during panel outages. A definitive same-native
refusal (`session-occupied`) stops new submissions until explicit retry or `/connect-argo off`.
An unavailable panel cannot arbitrate across processes; the native host's own file locking
still applies.

With business tools and an active connection attempt, the native input hook also requires an
authenticated acknowledgement of the current admission and applicable role context. A refusal
or timeout drops that submission; use `/connect-argo` to retry, then send a new submission.
`/connect-argo off` cancels pending admission and allows new ordinary conversation without a
business credential. OMP can serialize slash submissions behind its current input hook, so the
slash command takes effect when that hook returns. Native transfer cancels old submissions;
late receipts and role reads cannot admit the replacement. This wait also precedes automatic
compaction triggered by native input, not internal traffic that never crosses the hook.

**Startup policy applies to the process's first main-session entry.** A later native entry follows
the transfer rules above, not another application of startup policy. A policy edit takes effect in
the next process only.

**State is not remembered across starts.** connect-argo still declares `memory` persistence and
`none` inheritance. A previous process's row, an old persisted payload, or a subagent's activity
never stands in for this process's own register; only a receipt from this session's attempt enables
it. A process that **starts by resuming** a session is still making its first owner start, so that
session takes the selected mode's choice: a manual-mode resume stays off, and an automatic-mode
resume attempts its register then. The old branch payload is never read (memory State is never
seeded from it) and the startup attempt writes no value of its own — the receipt-backed activation
is what writes `enabled`. After startup, `/connect-argo` and `/connect-argo off` keep their ordinary
directed-command semantics, including repeated invocations and the existing no-UI/subagent refusals.

Evidence: [`tests/connect-argo/startup-modes.test.ts`](../../tests/connect-argo/startup-modes.test.ts)
drives both entrypoints, the controlled latch, the failure shapes and the admission refusals at the
OMP assembly seam;
[`tests/connect-argo/startup-lifecycle.test.ts`](../../tests/connect-argo/startup-lifecycle.test.ts)
holds the attempt across an `off`, a transfer and a disposal on a controlled clock;
[`tests/harness-dock/connect-argo-startup.test.ts`](../../tests/harness-dock/connect-argo-startup.test.ts)
loads the real entrypoint files into the fixed harness, reads the panel double's requests and the
marker frames, and restores sessions across independent processes — including a planted old
`{enabled:true}` payload and the no-payload control;
[`tests/harness-dock/connect-argo-lifecycle.test.ts`](../../tests/harness-dock/connect-argo-lifecycle.test.ts)
runs the races, the post-start navigation and a policy edit beside codebase-tools in real isolated
sessions.

## Transport and configuration

The extension's outbound call is the framework's general HTTP interface — `request` from
[`framework/interface/general/http.ts`](../../framework/interface/general/http.ts) — rather than a transport of its own: each panel
request states a direct connection (`proxy: false`) and the extension's own configured wait, and the
framework's client makes the connection and imposes the budget, over the whole exchange the body read
included. Every event uses `POST /api/sessions/events`.

| Event | Envelope |
| --- | --- |
| Full `report` | `{kind,sessionId,data:{harness,cwd,pid,business,inputPort?,compactModes,sessionFile?,sessionName?,model?,forkSources,launch?,value,roundSequence,ready,timestamp,contextUsage,compactStatus,compactSequence}}` |
| Compact `report` | `{kind,agentId,data:{value,roundSequence,ready,timestamp,sessionName?,contextUsage,compactStatus,compactSequence}}` |
| `launch_ended` | `{kind,sessionId,data}` with the launch evidence above |
| `unregister` | `{kind,agentId}` |

The full report and withdrawal carry no token. The full response must contain
`{outcome:"registered",agentId,token,onlineCount,historySaved:true}`. Compact reports and
unregister send `x-argo-agent-id` and `Authorization: Bearer <token>`. The server confirms them
with `{outcome:"accepted"}`. An invalid token ends local reporting without a new registration.

`contextUsage` contains `{tokens,contextWindow,provider?}` from the active model. A provider
change triggers a report even when both counts stay the same. If the host has no valid
reading, `contextUsage` is `null`. The window is the host's full window, not a display budget.

`timestamp` is the sender's monotonic `performance.now()` reading in milliseconds, not wall
time. If calls share a clock tick, the next timestamp advances by one microsecond. Startup
retries include `data.retryCount` and `data.lastError`. The only error categories
are `timeout`, `transport`, `http`, and `invalid-receipt`.

Pi and OMP send the native session name in the full report. A string sets the name, `null`
clears it, and an omitted field leaves it unchanged. Compact reports include a name only when
it changed or a previous update lacks confirmation. The next send samples the current name.
Connect-argo never writes the name back to the host.

### Direct session input

Each registration attempts to bind a new OS-assigned port on **127.0.0.1**. The optional
`inputPort` is an integer (1–65535), never a URL. Absence means undeliverable, not offline.
Registration refusal (including an ungrouped session), disconnection, revocation or transfer
retires the listener. The panel must not persist a port or send to a previous admission.
Both report forms carry `data.value` and `data.roundSequence`. The sequence starts
at zero per registration and counts observed owner Round starts, not messages or receipts.

After checking current authorization and selecting one online admission, send **one** direct
`POST http://127.0.0.1:<inputPort>/input`, without redirects, proxy, Origin, or bearer header.
Use `application/octet-stream`. The body (up to 8 MiB including framing) and HTTP 200 response
are each a fresh random 12-byte nonce, AES-256-GCM ciphertext of UTF-8 JSON, and 16-byte tag,
concatenated as raw bytes. Key: the 32 bytes of SHA-256 over UTF-8 of the current receipt's
`token` (no Bearer prefix). Request AAD: UTF-8 of `connect-argo/input/v1`. Response AAD: UTF-8 of
`connect-argo/result/v1` followed by the **request** nonce bytes. Neither a stale listener nor a
plain HTTP success can authenticate the result. A new admission requires a fresh token.

- Request: `{agentId:string,harness:"pi"|"omp",sessionId:string,input,mode?:"followUp"|"steer"}`.
  All three identities must match. Supply a literal string or a Skill object
  `{name:string,args:string,instructions:string}`. Use empty strings for absent arguments or
  instructions. The default is `followUp`; Skill steering is refused, never approximated.
- Response: `{"status":"submitted"}` (native call initiated, not model completion),
  `{"status":"rejected","reason":"..."}` (pre-call refusal) or `{"status":"unknown"}`. Treat
  any unauthenticated, missing or malformed response as unknown. Never infer a result from activity.
  Readiness refusals include a stable code and the affected stage in `reason`. For example,
  `[PARTICIPANT_ADDED]` means an extension joined the session, not that the target changed.
  Only `retryable:true` permits a fresh attempt. Keep the same Agent, native session and connection.
  Pi and OMP check the live session before allowing a retry for a busy gate, a newly joined
  extension or an expired readiness check. Never infer permission from the reason text or retry
  a cancellation, a session change, failed Skill preparation or an ambiguous result.

Interoperability example (test token `fixture-only`, fixed test nonces only; hex shows all wire bytes):

```text
{"agentId":"c","harness":"pi","sessionId":"s","input":"hello"}
000102030405060708090a0bae67f89bbd06cc305efb44f0808ca584206e5caab6161160cc0e36348772889cb38e3ead5f52aa641175735e1d5aab3f064e45148b9745aefb0b0fa4a48332ccb4beac8e5b9604f495bac5a25106bb
{"status":"submitted"}
0c0d0e0f1011121314151617f34d07c941eb6ad3cd034926372ced957d1f0f371e62c29be9c2cbd1f2a97092b9790069c217
```

### Native context compaction

The full report lists `compactModes`. Pi supports `default`. OMP supports `soft` and
`snapcompact`. An empty list means that this admission cannot start a compaction.

Send one `POST /compact` to the same listener with the same encryption, target checks,
and replay protection as `/input`. The JSON body contains only `{agentId,harness,sessionId,mode}`.
The extension checks the live session, activity, pending input, and compaction state before
it calls the host. It never sends a command as input, retries, or switches modes.

`submitted` means the extension invoked the host. It does not confirm a new history entry.
`rejected` reports a refusal. `unavailable` means the extension cannot use the native capability.
Treat an ambiguous result or a missing receipt as `unknown`.

Both report forms carry `compactStatus` and `compactSequence`, independent of Round state.
`compacting` means the extension observed a start. `idle` means it sees no active compaction.
The sequence starts at zero per admission and counts observed ends, including failures and
cancellations. OMP can report a terminal compaction entry without a matching start. Check
the native history for the result.

## Configuration

connect-argo's panel endpoint and its request budget are plain values in one file the framework reads
and validates at binding: [`config.yaml`](config.yaml)
(the convention `extensions/<id>/config.yaml`, overridable through `config.path`). That file is the
**only** source — the committed file *is* the repository's default, and there is no code default, no
environment override and no hot-reload entry — so a missing or illegal value refuses the extension at
binding instead of letting it run on an invented one.

| Key | Meaning |
| --- | --- |
| `endpoint` | The panel base URL. For a same-host panel, use loopback to avoid spending the request budget on mDNS resolution. |
| `requestTimeoutMs` | The wait budget of **one** HTTP request, in **milliseconds** (a whole number, 1–2147483647). |

`requestTimeoutMs` bounds ordinary reports, unregister, and launch withdrawal. The repository
ships `1000`. The native fork lookup has a separate budget of the same duration. Managed
startup reports use the [startup window](#managed-launch-observations) instead.
A validated configuration is read once per extension per process, so **a changed value takes effect
only after restarting the harness**, never inside the running process
([`tests/connect-argo/request-timeout.test.ts`](../../tests/connect-argo/request-timeout.test.ts)). The
behaviour is the same field the framework's `milliseconds` type and its "read once per process, no
environment or command-line override" rule describe
([framework capabilities](../../framework/docs/framework-capabilities.md#extension-configuration-declaration--file)).

Two facts this budget does not decide, and which the smoke list below must not confuse: a client that
has stopped waiting is **not** evidence that the panel did not receive or apply a request — a request
can be received, processed and applied while its answer is still on its way — and Panel session
registration (the panel's row) is a different thing from Panel session online status (the panel's own
judgement that a row has been heard from recently enough). The panel's two session windows
(`[sessions] online_timeout_seconds`, delivered default 10s, and `offline_retention_seconds`,
default 30s) and its fixed 5s scan cadence are server-side numbers derived from nothing this
extension sends, so adjusting `requestTimeoutMs` requires **no change to Pi-Argonauts**
([`tests/connect-argo/panel-registration-lifecycle.test.ts`](../../tests/connect-argo/panel-registration-lifecycle.test.ts)).
Both terms are this context's vocabulary in [GLOSSARY.md](GLOSSARY.md).

## H1d — automatic startup interactive acceptance (P18, P19; visual)

The automated face of this round is
[`tests/harness-dock/connect-argo-startup.test.ts`](../../tests/harness-dock/connect-argo-startup.test.ts):
a held register keeps the marker off and prevents the first model request until admission is
confirmed; a refusal renders the existing failure text, sends no state report or heartbeat, and
blocks input until the operator retries or turns connect-argo off; the real
isolated panel's own table shows the startup row, its state report and the command's removal.
What remains to a person is the rendered terminal: no enabled marker before a valid receipt, the
marker after it, and the failure feedback with no marker. Prepare a throwaway deployment and an
isolated panel; do not point any of this at the formal panel, the default agent state or a running
session.

The real-panel test helper copies the sibling checkout's `meta-data/task-options.toml` into each
run's temporary working directory. Pi-Argonauts requires that catalog at startup; relative
paths resolve from the process working directory, not from `--config`. Only the delivered metadata
is copied: `.data/` and all runtime state stay isolated. `PI_ARGONAUTS_BINARY` overrides the executable,
not the catalog source, so it must accept the current sibling checkout's metadata format.

```bash
ACCEPT_ROOT=.cache/connect-argo-accept
mkdir -p "$ACCEPT_ROOT/agent-state" "$ACCEPT_ROOT/sessions" "$ACCEPT_ROOT/work" \
  "$ACCEPT_ROOT/deployment/extensions" "$ACCEPT_ROOT/panel"

# The deployment copy the entrypoint imports; only its copied config.yaml is changed below.
cp -r framework adapters entrypoints "$ACCEPT_ROOT/deployment/"
cp -r extensions/connect-argo "$ACCEPT_ROOT/deployment/extensions/"

# An isolated Pi-Argonauts panel: its own metadata and working directory, mDNS off.
# Reserve 18788 for this run; the formal panel uses 18787.
mkdir -p "$ACCEPT_ROOT/panel/meta-data"
PROJECT=$(realpath "${PI_ARGONAUTS_REPO:-../pi-argonauts}")
cp "${PI_ARGONAUTS_METADATA:-$PROJECT/meta-data/task-options.toml}" "$ACCEPT_ROOT/panel/meta-data/"
PANEL_BINARY=$(realpath "${PI_ARGONAUTS_BINARY:-$PROJECT/backend/target/debug/examples/safe_shutdown_shell.exe}")
cat > "$ACCEPT_ROOT/panel/pi-argonauts.toml" <<TOML
core.node = 'node'
core.roots.data = '.'
[core.server]
listen_addr = "127.0.0.1:18788"

[core.agent_host]
active = 'tui'
implementations.tui.entry = '$PROJECT/agent-host/herdr-tui/index.mts'
implementations.tui.config = { workspace_name = 'unused', executable = 'unused-herdr.exe' }

[sessions]
online_timeout_seconds = 30
offline_retention_seconds = 30

[operations.start]
script = 'unused.bat'
working_directory = '.'

[operations.stop]
script = 'unused.bat'
working_directory = '.'

[mdns]
enabled = false
TOML
(cd "$ACCEPT_ROOT/panel" && "$PANEL_BINARY" --config pi-argonauts.toml)

# In another terminal, point only the deployment copy at that panel.
printf 'endpoint: "http://127.0.0.1:18788"\nrequestTimeoutMs: 1000\n' \
  > "$ACCEPT_ROOT/deployment/extensions/connect-argo/config.yaml"
```

Use only `safe_shutdown_shell` for this check. Set `PI_ARGONAUTS_BINARY` to its absolute path
if you built it outside the default debug directory. The isolated agent state starts empty, so
authenticate the chosen model for that state by the host's normal login/API-key step, as the
[framework isolation rule](../../framework/README.md#human-acceptance-and-cutover) describes — never
by reading the formal configuration. Launch the automatic entrypoint with that isolated state, and
start the recording before the process starts:

```bash
PI_CODING_AGENT_DIR="$PWD/$ACCEPT_ROOT/agent-state" "${OMP_CLI:-omp}" \
  --no-extensions -e "$PWD/$ACCEPT_ROOT/deployment/entrypoints/omp-auto/connect-argo.ts" \
  --session-dir "$PWD/$ACCEPT_ROOT/sessions" --cwd "$PWD/$ACCEPT_ROOT/work" \
  --model <provider>/<model>
```

**P18 — the marker follows the receipt.** At the session's start there is no `⚓ connectArgo` line
and no enabled notice. The startup register is attempted without a command; once the isolated panel
answers, the notification `已接入 Pi-Argonauts 面板（当前 1 个在线会话）` appears (the count is the
panel's own) and the marker line appears with it. A recording from before launch through that
notice is the evidence. A prompt submitted before admission must not send a model request until
admission is confirmed. The panel's read side
(`curl -N http://127.0.0.1:18788/api/sessions/events`) shows the same row arriving, so the
terminal and the panel's own table carry the same order. The pre-receipt interval is asserted
exactly by the held-register case above; the visual check confirms how those two states render.

**P19 — a failed registration stays off.** Stop the panel, exit the session, and launch the same
automatic entrypoint again in a fresh process. The terminal shows
`无法连接 Pi-Argonauts，未启用；连接失败，请检查面板地址和监听状态`, no marker and no enabled notice. Type a prompt: the
input is refused without reaching the model. Restart the panel, then run `/connect-argo`; the marker
and connected notice appear. Submit a new prompt and verify only that prompt runs. Alternatively,
use `/connect-argo off` to continue ordinary conversation without Agent authority.

Until the user confirms these rendered observations, the visual part of P18/P19 stays
**unverified**; the automated results prove the protocol, State latch and order, not how the
terminal draws them.

## H3b — cut over connect-argo

Check registration, state changes and explicit disconnect on an isolated panel before replacing a deployed implementation. For automatic startup, use the interactive drill above. Follow the load-source and restart rules in [H3](../../framework/README.md#h3--permanent-cutover-and-cutover-smoke).

1. Back up the current load configuration and preserve the implementation it selects. Before stopping it, run `/connect-argo off` and check the old panel row. Disconnect stops local reports and attempts unregister. If the panel did not confirm removal, check its row and expiry settings rather than treating a timeout or process exit as an unregister.
2. Set `endpoint` in the replacement's [`config.yaml`](config.yaml) to the intended panel. Use `http://127.0.0.1:18787` for a same-host panel on the default port. The panel listener must accept that address.
3. Switch to exactly one replacement entrypoint in the desired startup mode. Stop discovering the old implementation without removing other extensions you still use. Restart the harness as a whole process.
4. Check that the panel shows one row for the current session and the TUI shows `⚓ connectArgo` after the registration receipt. Use `/connect-argo` to register in manual mode. A second `/connect-argo` must reuse the row. Run a turn and check that the panel moves from `工作中` to `等待用户输入`. Run `/connect-argo off` and verify both marker and row are gone.
5. To roll back, explicitly disconnect the replacement before stopping it. Restore the previous configuration and implementation as the only load source, then restart and verify against the intended panel.
