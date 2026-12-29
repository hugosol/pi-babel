# Durable workflow

A chief delegates Tasks and Maps. Managers coordinate Map node work and review the results.

## Language

**Behavior**:
A reusable business capability. A Behavior can refer to a Task, a Map or a TypeScript script, or have no target yet.
_Avoid_: Agent, execution, Map invocation

**Task delegation**:
An approved chief assignment to start an independent Pi or OMP Task Agent. A startup receipt does not mean that the work is complete or that the chief received a report.
_Avoid_: Map invocation, node dispatch

**Map invocation**:
One execution of a named Map definition under one manager. A Map invocation can be the work assigned to a node in another Map.
_Avoid_: Map definition, node dispatch

**Frozen Map definition**:
The execution definition selected for one Map invocation. Each nested invocation selects its own definition when it begins; later definition changes do not alter an invocation already created.
_Avoid_: Entire-run configuration snapshot, runtime state

**Map variable**:
A name for one file in a Map invocation. The variable can receive its file from a public input, a default, or a node output.
_Avoid_: Named parameter, file content

**Public input**:
A name the caller uses to provide text or an existing file for a Map variable. The invocation makes text available as a file.
_Avoid_: Business request, node input

**File binding**:
The association between a Map variable and one file. The association is fixed for the invocation, but the file contents can change.
_Avoid_: File copy, content snapshot

**Candidate output**:
A file a node proposes under a local name in a ready report. It can change until the manager completes the node and binds its outputs.
_Avoid_: File binding, public output

**Node dispatch**:
One assignment of a node's work within a Map invocation. A node dispatch may execute leaf work or manage a child Map invocation.
_Avoid_: Map invocation, node definition

**End dispatch**:
A dispatch that starts an end node's Agent and completes when submission of the initial input is confirmed. It produces no report, is not consumed by `collect`, and occupies no dispatch slot.
_Avoid_: Report submission, node completion

**Auto close**:
A choice for one Task delegation or node dispatch that closes all online managed instances of the executing Agent after completion. A dispatch that started no execution Agent records the outcome instead of closing an Agent.
_Avoid_: Agent exit, process shutdown

**Dispatch hold**:
A restriction on new node dispatches within one Map invocation after a failed or unconfirmed startup. It does not stop previously started work or prevent its reports from being submitted or consumed.
_Avoid_: Map pause, cancellation

**Dispatch slot**:
One unit of a Map invocation's dispatch capacity. A dispatch that can produce a report occupies one slot; an end dispatch does not. A slot is released once, when the first valid ready report for that dispatch is recorded. Report consumption is separate.
_Avoid_: Task, running model request

**Dispatch limit**:
An optional maximum on occupied dispatch slots, fixed by the frozen definition for one Map invocation. With no limit, capacity does not restrict which otherwise eligible nodes can be dispatched.
_Avoid_: Model concurrency, host process limit

**Report submission**:
A node execution's report recorded against the dispatch that produced it. Its presence does not establish that the manager has consumed it.
_Avoid_: Report consumption, result approval

**Report notification**:
An advisory notice to a Map manager that a submitted report is available. Receiving the notice does not consume the report or change the dispatch slot.
_Avoid_: Report submission, report consumption

**Report consumption**:
The manager's receipt of a newly submitted report. It does not approve the work or complete the node.
_Avoid_: Report submission, completion

**Approval request**:
A request for the operator’s decision on one specific chief delegation or node dispatch approval. Reopening the request does not create a new decision; an existing decision applies only to that operation. Approving a chief delegation approves the request, not the Map definition; the invocation selects the definition when it begins.
_Avoid_: Report consumption, node completion

**End node handoff**:
The transfer to the operator of an independent Agent started by a Map's end node. The Map can finish without waiting for that Agent's work to complete.
_Avoid_: Report submission, node completion, Agent exit

**Public output**:
A named file binding a finished Map makes available to its parent. A nested node reports these bindings without replacing them.
_Avoid_: Progress report, file contents
