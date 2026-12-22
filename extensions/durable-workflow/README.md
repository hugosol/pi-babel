# Native durable workflow

`entrypoints/pi-durable/durable-workflow.ts` is an isolated deployment. It does not replace the workflow-agent deployment or use the old workflow ledger. Use separate storage.

## Deployment

Deploy the workflow module and the herdr-bot pi-durable host together. Workflow deployment v4 stores `agentId` on external dispatches and `launchId` on Task receipts. Start a new chief or Map after upgrading. Earlier deployments cannot be resumed or opened for history; keep both previous binaries and the original storage if you need to read them.

Call `createNativeWorkflow(sdk, context, { loadMap, model, ...options })` with Pi Durable 1.7.0. Supply the default model as `{ provider, modelId }`.

The paired herdr-bot deployment uses the original Bot catalog and scheduler Map directory. A chief delegates by Bot ID, not by Task ID or Map filename. Do not create a second `maps.json` in the candidate format. A root native Map manager uses its launch model or the deployment default; a nested Map manager uses the manager Task declared on its node. Pi and OMP Tasks and nodes use their original Task, Suite, skills, model, working directory, and startup path.

Each invocation owns its frozen `definition`. The root definition is loaded for delegation approval and that approved definition is used to create the invocation. A nested Map is loaded only when dispatched. Existing invocations keep their definitions after source edits or reopening; a later invocation can load an updated definition. The deployment does not preload the recursive Map tree. Missing nested definitions fail when called.

For a direct SDK integration, `loadMap(name)` returns one `MapDefinition`. `limit` counts dispatch slots, `dependsOn` refers to nodes in that same Map, and nested outputs select child public outputs by name. The host converts original data into this execution input; it is not another configuration authority. A node's `target` is resolved on dispatch by `resolveNode` to a native Map, an external Agent, a Script Bot or an end dispatch. A native Map target carries the declared manager Task's model, instructions, thinking level and cwd. `startNode` starts an external Agent through its existing entrypoint and returns its actual Agent identity; `submitNode` then sends that node's work input, so the identity is durable before the node asks for its own role context. `launchScript` starts a Script Bot and returns a process receipt; `awaitScript` reads the terminal result for the same dispatch. A Script Bot does not create an Agent. A node with neither `target` nor `map` executes as a native leaf with `baseExtensions`, as used by the SDK smoke fixture.

An end node resolves to an `end` dispatch. Its Agent starts once with the standalone end-node role, and the dispatch is recorded as completed when the startup receipt is confirmed. It produces no report, is never consumed by `collect`, and does not occupy a dispatch slot. A failed or unconfirmed startup leaves the dispatch pending, so `finish` refuses and the Map needs operator handling. The end Agent remains open after the Map finishes.

1. Call `open(storage, { models, ...options })`, then `openChief()`. The stored deployment model and extension selection must match. Current source Map definitions do not have to equal definitions already frozen by historical invocations. Incompatible storage is not automatically migrated.
2. Submit the operator's request with the chief conversation's native `submit` method. To resume existing work without submitting a new request, call `harness.resume()`. Open a new deployment instance to reopen storage after closing the Harness.
3. Read `pendingApprovals()` from trusted host code. Pending approvals have no business deadline and retain their ID when you reopen storage. Use `answerApproval(id, approved)` to answer an applicable request. Resending the recorded decision returns `true`, even after the operation completes. An opposite decision or an unknown, closed, or stale request returns `false`. Do not expose the answer method as a model tool.
4. Read business state with `snapshot()`. It returns detached `calls`, `roles`, and `approvals`. Each call includes its frozen definition; there is no global current Map dictionary. Native Task outcomes and conversation entries do not replace business state.
5. The trusted external-node transport uses `nodeContext(agentId)`, `approveNode(agentId, executionId, source)`, and `reportNode(agentId, report)`. Keep the original caller authentication and approval checks in that transport. These methods are not model-callable approval tools. Reports enter the same native collect and handoff protocol as native nodes.

## Chief entrypoint

Supply `chiefDefinitions`, `prepareDelegation`, `authorizeChief`, `launchTask`, and `readChiefReport` in the herdr-bot integration. The chief uses them to query definitions, prepare an approval, verify current authority before recording an operator answer or starting a Map, start a Task, and explicitly read a saved report. `prepareDelegation` returns either display details for a Task or the current Map definition and manager settings for a Map. A deployment used only for the scheduler does not need these callbacks.

For a Map delegation, `prepareDelegation` may return `parameters`, a named-value object from `chief_delegate`. The approved values are frozen in the Map invocation and shown in the root manager work input; Task delegations reject them. Real file inputs remain separate and unsupported in this unit.

After approval, `launchTask` receives the stable delegation ID and approved arguments. The host loads the current Task and Suite at execution. A successful tool call returns a startup receipt with `launchId` and `stage`. The optional `agentId` identifies the persistent Agent. It does not wait for work or a report. A refused approval never starts an Agent. An uncertain startup is not retried automatically. A Map approval uses its frozen Map definition and returns an independent manager conversation.

After checking current chief authority and report provenance, the trusted host calls `receiveChiefReport({ reportId, report })`. The chief receives the full report once per ID. A repeated receipt returns `process: false` without a new model run. Delivery does not mean presentation, reading, or acceptance. The operator can still ask to view the saved report using `chief_read_report`.

## Scheduler entrypoint

The scheduler keeps its existing preview and commit interaction. A trusted caller opens storage, then calls `openMap({ launchId, map, definition, request, parameters?, files?, instructions?, thinkingLevel? })` with the approved frozen definition, named parameter values and file bindings. This does not call `loadMap` for the root or request chief approval. The manager uses the deployment model and the supplied Task instructions and thinking level. Nested Maps still load their definitions when dispatched.

A file binding is `{ id, path, zoneId? }`. The invocation freezes the reference, not the file content. `path` is resolved when the binding is admitted; the file must still exist when a node consumes it. A node `run` rule selects a source binding by `run_file_ref` and names the delivered input by `id`. A nested Map receives the bindings of its node's input rules, and every required child root file must be bound explicitly. File bindings and named parameters are validated separately; a file binding is never converted into a parameter value.

`openMap` returns `{ launchId, callId, conversationId, anchorConversationId }`. The anchor is an idle native ownership root, not a chief. The manager owns the workflow tools; Pi/OMP nodes use their original execution entrypoints. Repeating the same admitted launch returns its receipt. Reusing its ID with different inputs is rejected.

Call `harness.resume()` to execute admitted work. After reopening, use `mapLaunch(launchId)` to read the saved receipt without loading or admitting a new Map. Read completion and outputs from `snapshot().calls[callId]`. A scheduler Map does not submit its result to a chief. Chief and scheduler roots use separate storage; do not call `openChief()` on a scheduler deployment. Earlier candidate storage is rejected, not migrated.

The original Map's `parameters: "json"` input takes its value from the scheduler form or a selected JSON file. Approval freezes the value, not the file path. For each node, `run_file_ref` selects a source parameter and `id` names the input delivered to the target resolver. References can reuse the same full value across nodes. The Windows herdr-bot Script Bot adapter materializes mapped values for the original script runner when it dispatches the node. A successful validated script result is automatically approved and reported; the manager still explicitly completes the node. Failure, invalid outputs or an unconfirmed result cannot satisfy downstream dependencies. Non-script targets do not accept named parameter bindings.

The paired CLI uses the receipt's manager ID for its existing manager page and history, while retaining the anchor for storage ownership. Scheduler authorization and node approval rules remain unchanged. The scheduler entrypoint does not expose chief tools or add new UI.

## Workflow tools

| Role | Tool | Arguments |
| --- | --- | --- |
| Chief | `chief_definitions` | `{ kind: "bots" \| "tasks" \| "maps" \| "zones", id? }`. Only `tasks` and `maps` accept an ID. |
| Chief | `chief_delegate` | `{ botId, zoneId, input, materials: [{ id, zoneId, path }], parameters?, managerTaskId?, output_rule?: [{ id }] }`. Use an empty array for no materials. Supply `managerTaskId` only for Maps. `parameters` is a named-value object accepted only by a native durable Map; Task delegations reject it. A Map input whose definition declares `parameters: "json"` is a named parameter and must be passed under `parameters` keyed by input ID, not in `materials`; `materials` carries only real file bindings. Each delegation requires operator approval. |
| Chief | `chief_read_report` | `{ id }`. Reads the complete saved report without admitting it again. |
| Manager | `run` | `{ action: "status" }`, `{ action: "dispatch", nodeId }`, `{ action: "complete", nodeId, reason }`, or `{ action: "finish", outputs }`. |
| Manager | `collect` | `{}`. Returns new reports once. If no report is ready and a slot is occupied, waits without another model request. |
| Node | `approve` | `{}`. A manual node requires operator approval for this dispatch. |
| Node | `report` | `{ body, can_complete, outputs? }`. A nested node omits `outputs`; a ready report uses its finished child Map's public outputs. |

Each output is an `{ id, path }` file binding. Leaf reports can accumulate bindings across reports. A manager can complete a node only after approval, a latest ready report, and registration of its required outputs. Completion does not consume reports. `collect` releases a slot once when it consumes a new ready report for that dispatch, even if the node's Task is still live. `finish` requires every node to be complete. It selects accepted node outputs by name and path, and a repeated `finish` returns the original public outputs. Finishing a child Map does not approve or complete the parent node. Finishing a chief-delegated top-level Map admits its result to that chief once, with the original request, latest node reports, and the output bindings selected by `output_rule`. A scheduler root retains its result for the scheduler to read. Result admission and the lifecycle Task completion share one native transaction. The chief presents that result; admission is not proof that the operator has read it.

The factory does not serve HTTP. The paired herdr-bot `native_workflow = { module }` configuration connects its existing scheduler and chief pages and original Map source to this candidate, using separate storage from its legacy `runtime_module` deployment. The page supports indefinite approvals, dismissal without refusal, and resending the same decision after a lost receipt. Native workflow state remains authoritative. The host supplies the model, file tools, storage, and approval transport. Failed-node resolution, business retries and storage migration are not provided. The original-Map adapter uses one dispatch slot, supports end nodes as startup handoffs, and rejects Run inputs declared as files rather than parameters; it does not silently replace them with native leaf work.

Run `bun run smoke:native-workflow -- --controlled` for a local SQLite run with a controlled provider and an actual file write. Run `bun run smoke:native-workflow` with `DURABLE_PROVIDER`, `DURABLE_MODEL`, and provider credentials to exercise a real model. The controlled run does not establish real-model behavior.

To use an existing Pi login, set `DURABLE_AUTH_FILE` to its `auth.json` and use the exact provider/model IDs from Pi settings (for example, `openai-codex` and `gpt-6.1-sol`). Only the selected provider is read. The smoke does not modify the file or refresh OAuth tokens; refresh an expired login in Pi first. Set `HTTP_PROXY` and `HTTPS_PROXY` for a proxy, including its scheme (for example, `http://127.0.0.1:10808`). Controlled mode does not read the credential file.
