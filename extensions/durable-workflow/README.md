# Native durable workflow

`entrypoints/pi-durable/durable-workflow.ts` is an isolated deployment. It does not replace the workflow-agent deployment or use the old workflow ledger. Use separate storage.

## Deployment

Deploy the workflow module and the Pi-Argonauts pi-durable host together. Workflow deployment v6 uses Behavior IDs for chief delegation. Finish old work and resolve pending approvals before switching. Use new storage and keep the prior storage and binaries for history. The runtime refuses to open older deployments or resume their pending approvals.

Call `createNativeWorkflow(sdk, context, { loadMap, model, prepareFiles, checkFiles, ...options })` with Pi Durable 1.7.0. Supply the default model as `{ provider, modelId }`.

The paired Pi-Argonauts deployment uses the scheduler’s Behavior catalog and Map directory. A chief delegates by Behavior ID, not by Task ID or Map filename. Do not create a second `maps.json` in the candidate format. A root native Map manager uses its launch model or the deployment default; a nested Map manager uses the manager Task declared on its node. Pi and OMP Tasks and nodes use their original Task, Suite, skills, model, working directory, and startup path.

Each invocation owns its frozen `definition`. For a chief delegation, the host checks the approved settings against the current definition again at launch. If the plan has changed, the host refuses the launch. The scheduler supplies its approved definition directly. A nested Map is loaded only when dispatched. Existing invocations keep their definitions after source edits or reopening; a later invocation can load an updated definition. The deployment does not preload the recursive Map tree. Missing nested definitions fail when called.

For a direct SDK integration, `loadMap(name)` returns one `MapDefinition`. `limit` counts dispatch slots, `dependsOn` refers to nodes in that same Map, and nested outputs select child public outputs by name. The host converts original data into this execution input; it is not another configuration authority. A node's `target` is resolved on dispatch by `resolveNode` to a native Map, an external Agent, a Script Behavior or an end dispatch. A native Map target carries the declared manager Task's model, instructions, thinking level and cwd. `startNode` starts an external Agent through its existing entrypoint and returns its actual Agent identity; `submitNode` then sends that node's work input, so the identity is durable before the node asks for its own role context. `launchScript` starts a Script Behavior and returns a process receipt; `awaitScript` reads the terminal result for the same dispatch. A Script Behavior does not create an Agent. A node with neither `target` nor `map` executes as a native leaf with `baseExtensions`, as used by the SDK smoke fixture.

An end node resolves to an `end` dispatch. Its Agent starts once with the standalone end-node role. The dispatch completes only when submission of the initial input is confirmed. It produces no report, is never consumed by `collect`, and does not occupy a dispatch slot. A failed startup or unconfirmed submission leaves the dispatch pending and blocks `finish`. The end Agent remains open after the Map finishes.

Only the operator can retry input that was definitely not submitted. The trusted host supplies a nonempty `retryId` on the `submitNode` error only in that case. For an operator retry, submit the same input to the same Agent and call `recordEndInput({ parent, agentId, retryId, failure? })` with the result. Omit `failure` only on confirmed submission. An unknown outcome has no retry ID and must not be resent. Never expose this method as a model tool.

1. Call `open(storage, { models, ...options })`, then `openChief()`. The stored deployment model and extension selection must match. Current source Map definitions do not have to equal definitions already frozen by historical invocations. Incompatible storage is not automatically migrated.
2. Submit the operator's request with the chief conversation's native `submit` method. To resume existing work without submitting a new request, call `harness.resume()`. Open a new deployment instance to reopen storage after closing the Harness.
3. Read `pendingApprovals()` from trusted host code. Pending approvals have no business deadline and retain their ID when you reopen storage. Use `answerApproval(id, approved)` for node approvals or direct SDK integrations without an operator adapter. It returns `true` for the recorded answer and `false` for conflicting or stale answers. For structured chief proposals, use `decideDelegation` as described below. Never expose approval methods as model tools.
4. Read business state with `snapshot()`. It returns detached `calls`, `roles`, and `approvals`. Each call includes its frozen definition; there is no global current Map dictionary. Native Task outcomes and conversation entries do not replace business state.
5. The trusted external-node transport uses `nodeContext(agentId)`, `approveNode(agentId, executionId, source)`, and `reportNode(agentId, report)`. Keep the original caller authentication and approval checks in that transport. These methods are not model-callable approval tools. Reports enter the same native collect and handoff protocol as native nodes.

## Chief entrypoint

Supply `chiefDefinitions`, `prepareDelegation`, `authorizeChief`, `launchTask`, and `readChiefReport` in the Pi-Argonauts integration. The chief uses them to query definitions, prepare an approval, verify current authority before recording an operator answer or starting a Map, start a Task, and explicitly read a saved report. `prepareDelegation` returns either display details for a Task or the current Map definition and manager settings for a Map. A deployment used only for the scheduler does not need these callbacks.

The paired host also supplies `operator.proposal(message)` to recover the original delegation and `operator.review({ args, original, selection })` to validate the operator's choices. The Behavior and its target stay fixed. Map choices include the manager Task, Dock, request, text parameters and files. An empty request is allowed. Empty text and an omitted input are distinct. Task choices include the launch options, request, files and required outputs. Task delegations require a nonblank request and reject `parameters`. Only a Task selection can include `autoComplete: true`. The operator chooses this for one delegation to approve results on delivery and close the executing Agent after success. Omit it for manual approval and no automatic close. This choice never changes another Task or a Map node.

Call `decideDelegation(id, { requestId, approved: true, selection })` to approve. To refuse, pass `{ requestId, approved: false, feedback? }`. Generate a new 32-character lowercase hexadecimal request ID for each decision. The method returns the recorded answer. It rejects conflicting decisions, including changes to `autoComplete` under the same request ID. If the reply is lost, call `delegationReceipt(id, requestId)` without submitting another decision. It returns `true` for approval, `false` for refusal or `null` if no matching decision exists. A receipt confirms the decision, not startup.

After approval, `launchTask` receives the stable delegation ID, the original arguments and a separate `review` with the selection, original proposal and validated plan digest. The host checks the current Task and Suite at execution. The chief sees the adopted choices and changed fields in the tool result, or the operator's reason for refusing. A successful tool call returns a startup receipt with `launchId` and `stage`. The optional `agentId` identifies the persistent Agent. It does not wait for work or a report. A refused approval never starts an Agent. An uncertain startup is not retried automatically. An approved Map starts in an independent manager conversation.

A Task executor calls `approve_and_report` on success. Approval survives a failed report save. A completed Task cannot submit another report. A chief Map instead delivers once on `finish`. The manager first completes all nodes and verifies the public outputs. The finished invocation records its automatic approval and report. Its original `Workflow result` message carries only the requested public outputs. A child Map still needs a separate parent handoff.

After checking current chief authority and report provenance, the trusted host calls `receiveChiefReport({ reportId, report })`. The chief receives the full report once per ID. A repeated receipt returns `process: false` without a new model run. Delivery does not mean presentation, reading, or acceptance. The operator can still ask to view the saved report using `chief_read_report`.

## Scheduler entrypoint

The scheduler keeps its existing preview and commit interaction. A trusted caller opens storage, then calls `openMap({ launchId, map, definition, request, parameters?, files?, instructions?, thinkingLevel? })` with the approved frozen definition, named text values and file bindings. This does not call `loadMap` for the root or request chief approval. The manager uses the deployment model and the supplied Task instructions and thinking level. Nested Maps still load their definitions when dispatched.

A file binding is `{ id, path, dockId? }`. A Map declares `variables`, public `inputs` and `outputs`. The Map and each node map their own names to variable IDs in `inputBindings` and `outputBindings`. A node receives only files mapped to its local inputs. Dispatch fixes the paths, not the contents. A child Map receives the same files under its public input names, even for text inputs.

The host implements two file operations:

- `prepareFiles({ callId, dockId?, variables, inputBindings, files?, parameters? })` resolves defaults, materializes text once per invocation, and checks file identity and readability. It returns files named by variable ID. Reopening an admitted call does not prepare files again.
- `checkFiles({ files, unique })` checks readability before dispatch, report, completion, and finish. For binding operations the runtime sets `unique` and sends all proposed and existing bindings. The host rejects two variables that refer to the same file.

`openMap` returns `{ launchId, callId, conversationId, anchorConversationId }`. The anchor is an idle native ownership root, not a chief. The manager owns the workflow tools; Pi/OMP nodes use their original execution entrypoints. Repeating the same admitted launch returns its receipt. Reusing its ID with different inputs is rejected.

Call `harness.resume()` to execute admitted work. After reopening, use `mapLaunch(launchId)` to read the saved receipt without loading or admitting a new Map. Read completion and outputs from `snapshot().calls[callId]`. A scheduler Map does not submit its result to a chief. Chief and scheduler roots use separate storage; do not call `openChief()` on a scheduler deployment. Earlier candidate storage is rejected, not migrated.

Script Behaviors receive local file bindings. A successful result requires all declared outputs. The runtime approves a valid result automatically, but the manager still explicitly completes the node. Failure, missing files and unconfirmed results block downstream dependencies.

The paired CLI uses the receipt's manager ID for its existing manager page and history, while retaining the anchor for storage ownership. Scheduler authorization and node approval rules remain unchanged. The scheduler entrypoint does not expose chief tools or add new UI.

## Workflow tools

| Role | Tool | Arguments |
| --- | --- | --- |
| Chief | `chief_definitions` | `{ kind: "behaviors" \| "tasks" \| "maps" \| "docks", id? }`. Only `tasks` and `maps` accept an ID. |
| Chief | `chief_delegate` | `{ behaviorId, dockId?, input, materials: [{ id, dockId, path }], parameters?, managerTaskId?, output_rule?: [{ id }] }`. Use an empty array for no materials. Tasks require `dockId` and reject `managerTaskId`. Maps require both unless the Map defines the corresponding defaults. Use public names for Map inputs. Pass text under `parameters` and existing files under `materials`. Each delegation requires operator approval. |
| Chief | `chief_read_report` | `{ id }`. Reads the complete saved report without admitting it again. |
| Manager | `run` | `{ action: "status" }`, `{ action: "bind_input", id, path }`, `{ action: "dispatch", nodeId }`, `{ action: "complete", nodeId, reason }`, or `{ action: "finish" }`. |
| Manager | `collect` | `{}`. Returns new reports once. If no report is ready and a slot is occupied, waits without another model request. |
| Node | `approve` | `{}`. A manual node requires operator approval for this dispatch. |
| Node | `report` | `{ body, can_complete, outputs? }`. A nested node omits `outputs`; a ready report uses its finished child Map's public outputs. |

Use `bind_input` to supply one missing public input by its public ID and an existing absolute file path. A manager cannot replace a binding. A missing required input blocks only nodes that use it. The runtime omits missing optional inputs.

Each reported file uses `{ id, path }`. Only ready reports change candidates. The receipt lists the local names accepted in `received` and the outstanding names in `missing`. A later ready report can add or correct candidates without another approval. Progress reports leave candidates unchanged but block completion until a new ready report. The manager needs approval, a latest ready report, and all required candidates to complete a node. Completion binds the entire group or none of it. Completion does not consume reports. `collect` releases a slot once when it consumes a new ready report for that dispatch, even if the node's Task is still live. `finish` requires every node to be complete. It reads the declared public outputs from bound variables, including inputs and defaults. It accepts no addresses or reason. A repeated `finish` returns the original public outputs. Finishing a child Map does not approve or complete the parent node. Finishing a chief-delegated top-level Map admits its result to that chief once, with the approved request, latest node reports, and the output bindings selected by `output_rule`. A scheduler root retains its result for the scheduler to read. Result admission and the lifecycle Task completion share one native transaction. The chief presents that result; admission is not proof that the operator has read it.

The factory does not serve HTTP. The paired Pi-Argonauts `native_workflow = { module }` configuration connects its existing scheduler and chief pages and original Map source to this candidate, using separate storage from its legacy `runtime_module` deployment. The page supports indefinite approvals, dismissal without refusal, and looking up a delegation decision after a lost receipt. Native workflow state remains authoritative. The host supplies the model, file tools, storage, and approval transport. The host does not retry business work or migrate storage. The original-Map adapter uses one dispatch slot and supports end node handoffs.

Run `bun run smoke:native-workflow -- --controlled` for a local SQLite run with a controlled provider and an actual file write. Run `bun run smoke:native-workflow` with `DURABLE_PROVIDER`, `DURABLE_MODEL`, and provider credentials to exercise a real model. The controlled run does not establish real-model behavior.

To use an existing Pi login, set `DURABLE_AUTH_FILE` to its `auth.json` and use the exact provider/model IDs from Pi settings (for example, `openai-codex` and `gpt-6.1-sol`). Only the selected provider is read. The smoke does not modify the file or refresh OAuth tokens; refresh an expired login in Pi first. Set `HTTP_PROXY` and `HTTPS_PROXY` for a proxy, including its scheme (for example, `http://127.0.0.1:10808`). Controlled mode does not read the credential file.
