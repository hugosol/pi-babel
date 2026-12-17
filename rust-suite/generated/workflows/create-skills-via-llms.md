# Create one skill from llms.txt

Read the bundle's llms.txt. Confirm the exact package, source and version match the plan. Use the exact skill value emitted by plan as the name. Write SKILL.md and substantial references/*.md in this same bundle. Keep llms.txt. Group APIs by module in the references, not separate top-level skills. Fill the template with the actual version, relevant keywords, usage, constraints, errors, feature requirements and existing examples. Omit sections without evidence and state missing facts. Do not copy placeholders, invent runnable examples or require activation banners. Use relative Markdown links and read every linked file before returning to sync for publication.

### SKILL.md Structure

````markdown
---
name: {skill}
description: |
  CRITICAL: Use for {crate_name} {feature} questions. Triggers on:
  {keyword1}, {keyword2}, {keyword3}, "{common question}",
  {中文关键词1}, {中文关键词2}, {中文问题}
---

# {CrateName} {Feature} Skill

> **Version:** {crate_name} {version} | **Last Updated:** {YYYY-MM-DD}
>
> Source: {verified local path or exact documentation URL}

You are an expert at the Rust `{crate_name}` crate. Help users by:
- **Writing code**: Generate Rust code following the patterns below
- **Answering questions**: Explain concepts, troubleshoot issues, reference documentation

## Documentation

Refer to the local files for detailed documentation:
- [{description}](references/{file1}.md)
- [{description}](references/{file2}.md)

## IMPORTANT: Documentation Completeness Check

**Before answering questions, the agent MUST:**

1. Read the relevant reference file(s) listed above
2. If file read fails or file is empty:
   - Report missing evidence. Never fetch or generate a replacement without a request.
3. If reference file exists, incorporate its content into the answer

## Key Patterns

{Core code patterns, 3-5 most commonly used patterns}

## API Reference Table

| Function/Type | Description | Example |
|---------------|-------------|---------|
| ... | ... | ... |

## Deprecated Patterns (Don't Use)

| Deprecated | Correct | Notes |
|------------|---------|-------|
| ... | ... | ... |

## When Writing Code

1. {Best practice 1}
2. {Best practice 2}
3. ...

## When Answering Questions

1. {Key point 1}
2. {Key point 2}
3. ...
````

