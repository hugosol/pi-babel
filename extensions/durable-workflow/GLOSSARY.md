# Durable workflow

A chief delegates Tasks and Maps. Managers coordinate Map node work and review the results.

## Language

**Task delegation**:
An approved chief assignment to start an independent Pi or OMP Task Agent. A startup receipt does not mean that the work is complete or that the chief received a report.
_Avoid_: Map invocation, node dispatch

**Map invocation**:
One execution of a named Map definition under one manager. A Map invocation can be the work assigned to a node in another Map.
_Avoid_: Map definition, node dispatch

**Frozen Map definition**:
The execution definition selected for one Map invocation. Each nested invocation selects its own definition when it begins; later definition changes do not alter an invocation already created.
_Avoid_: Entire-run configuration snapshot, runtime state

**Named parameter**:
A structured or text input value identified by name within one Map invocation. The value admitted with the invocation is fixed, regardless of where it came from.
_Avoid_: Named file input, free-form request

**Parameter schema**:
The declared field names, types, and requiredness of one named parameter value. The chief fills it, the approval form edits it, and the delegation boundary validates it.
_Avoid_: Input file format, material list

**Parameter mapping**:
An explicit assignment of one whole named parameter to one input name on a node. Multiple mappings can assign the same source value to different nodes.
_Avoid_: Implicit inheritance, field extraction

**File binding**:
A named input that points to a file instead of carrying its value. The invocation fixes the reference, not the content; a node reads the file when it consumes the input, so the file must still be available then. A file binding is never converted into a named parameter.
_Avoid_: Named parameter, file parameter

**Node dispatch**:
One assignment of a node's work within a Map invocation. A node dispatch may execute leaf work or manage a child Map invocation.
_Avoid_: Map invocation, node definition

**End dispatch**:
The node dispatch that starts an end node's Agent. It is completed when the Agent startup is confirmed, produces no report, is not consumed by `collect`, and occupies no dispatch slot.
_Avoid_: Report submission, node completion

**Auto close**:
A node setting that closes the Agent started for that node's dispatch after the manager completes the node. A dispatch that started no execution Agent records the outcome instead of closing an Agent.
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
