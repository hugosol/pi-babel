# Session capability

Start at [index.ts](index.ts): it defines the factory's `context.session` and exports the public
contracts in consumption order. The root holds the capability, current-observation and subscription
entries; `details/` holds public domain contracts, not implementation. Import from
`framework/interface/session`; no observation writer, constructor or native harness context is exposed.

Behavior, absence, dispatch and close-out semantics are documented beside their owning declarations,
not repeated here. For a complete consumer, see model-cost's
[shared runtime](../../../extensions/model-cost/shared-logic/runtime.ts) and
[pi assembly](../../../extensions/model-cost/harnesses/pi.ts).

Observation admission and withdrawal, source ordering, identity synthesis, Turn association and dedup,
Round end confirmation, Local access and close-out coordination stay behind this seam. Consumer tests
cross the same interface as extensions; internal tests may drive internal seams. Import checks enforce
engineering encapsulation, not a security sandbox for arbitrary code in the same process.

## Fork provenance and identity transfers

`context.session.forkSource(sessionId)` queries the direct history source of the specified native
session in the adapter's harness. It returns `fork` with the source `sessionId`, `root` when native
facts establish no source, or `unknown` with a reason. Missing, unreadable or ambiguous records are
not roots. The query does not switch the binding, require the original fork event, or infer an agent
parent, State Owner, ancestry root or shared Agent identity. Native records own persistence; the
framework creates no provenance store. An adapter without this outlet returns `unknown`.

OMP reads the requested session's native header through its live registry or read-only SDK storage.
Full forks can name a source ID; partial forks can name a source file. A `continuationOf` record is
not interpreted as a fork. Pi can use its current session manager's own identity-matching header
to verify a root before the session file is written. A missing file without that evidence is
`unknown`. For historical queries Pi locates sessions in native directories exposed to the binding.
Pi's lineage link also occurs on fresh provider children, so a link alone does not prove copied
history. A `fork` requires matching native message identity and content in the source; empty or
otherwise indistinguishable histories remain `unknown`, including after restart.

Pi agent parentage requires separate provider launch evidence. A fork source does not itself grant
an inherited Owner. Without enough evidence to classify a linked session, its Owner is unresolved;
this does not change its native identity or erase a transfer. The pinned provider exposes detached
child parent identity, but not equivalent identity for all in-process launches. A copied provider
child reopened outside that launch context is indistinguishable from a native fork in its transcript.

A fork that changes the active native identity uses the existing session transfer protocol: end the
session left with `transferred`, then start the session entered. The session left need not be the
fork source. Duplicate notifications for the same active identity do not create another transfer.
Already delivered work retains its original session identity. Query failure does not suppress a
real transfer, and recovering a session does not replay its historical transfer.

Other capability authoring contracts have not all moved: the root authoring entry is
`framework/interface` (with `defineExtension` and the definition/implementation contract), while
General's HTTP, safe-file, configuration and diagnostic calls live at their own
`framework/interface/general` entries. No capability or general entry exports Session types.
