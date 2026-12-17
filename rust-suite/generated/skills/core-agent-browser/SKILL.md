---
name: core-agent-browser
description: "Internal support skill for agent-browser CLI workflows used by rust-learner, docs-researcher, and crate-researcher. Use only when browser automation is explicitly required."
user-invocable: false
disable-model-invocation: true
---

# Browser Automation with agent-browser

Use Actionbook selectors per agents/_shared/fetch-strategy.md. The browser is an installed CLI, not the user's browser or a native OMP browser. Generate a fresh ID per lookup. Replace ID with that same value for the whole lookup. Quote the validated URL and selectors as data.

```sh
agent-browser --session ID open "URL"
agent-browser --session ID get url
agent-browser --session ID get title
agent-browser --session ID snapshot
agent-browser --session ID get text "main"
agent-browser --session ID close
```

Use the relevant manual selector instead of main where available. Re-snapshot after navigation. Record response status using the installed CLI's network observation support when available. Always close this ID, even after an error. Never close all sessions or connect to a personal profile.
