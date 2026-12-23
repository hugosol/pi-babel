# Glossary Map

## Contexts

- [Semantic Extension Framework](./framework/GLOSSARY.md): the shared harness foundation that owns extension behavior contracts and their mappings to supported harnesses.
- [connect-argo](./extensions/connect-argo/GLOSSARY.md): joins an agent session to the Pi-Argonauts panel; `/connect-argo` registers the current session, `/connect-argo off` disconnects it.
- [codeBaseTools](./extensions/codebase-tools/GLOSSARY.md): routes the agent's code exploration toward the codebase-memory-mcp graph and LSP, controlled by `/codebase-tools`.

- [model-cost](./extensions/model-cost/GLOSSARY.md): distinguishes response accounting, Turn usage, Round totals, Session totals, the accounting reset with its consumption archive and boundary balance reading, the storage root/baseline the consumption document lives in, the entry's display preference with its agent tree, season boundary wait and accrued bar, the host's widget drawing form, and the legacy widget's Turn statistic.

- [workflow-agent](./extensions/workflow-agent/GLOSSARY.md): node execution and reporting from Pi and OMP. Run and handoff completion are distinct from a framework Round or Agent exit.
- [durable-workflow](./extensions/durable-workflow/GLOSSARY.md): native chief and manager roles, Map invocations, dispatch slots, and report consumption. Business handoff remains distinct from native Task and Conversation lifetime.

- [Rust Suite](./rust-suite/GLOSSARY.md): distinguishes Rust mode, project crate skills and the local documentation cache.

- [pstack-suite](./pstack-suite/GLOSSARY.md): distinguishes the upstream snapshot and its baseline, the resource manifest, local adaptations, and delivered resources.

## Relationships

- **Framework → extensions**: each extension's shared logic crosses the framework's small public interfaces (`defineExtension`, `ompAdapter`) and reads, but does not own, the framework's State and contribution vocabulary.
- **connect-argo → framework**: connect-argo adds the panel-specific terms (Panel session registration, Panel registration attempt, Panel session online status, Panel session state, Panel Round completion observation); the framework's State, Owner, Marker area and Extension feedback vocabulary apply unchanged.
- **codeBaseTools → framework**: codeBaseTools consumes the framework's Injected prompt, History preservation and Marker area contracts; it has resolved no business term of its own yet.
- **model-cost → framework**: model-cost specializes the framework’s fact and measurement vocabulary (Unknown, No measurement policy, Known zero, Metric completeness, Known subtotal) for consumption accounting; Request, Assistant response, Turn, Round and Agent activity state retain their framework meanings. Glossaries define concepts; model-cost’s architectural tradeoffs are recorded in [its aggregate-accounting ADR](./docs/adr/0004-model-cost-aggregate-accounting.md), not encoded as framework-wide policy.
