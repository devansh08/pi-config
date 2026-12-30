---
description: Review and update AGENTS.md to reflect the current state of the project
---

Review and update the project's AGENTS.md file to accurately reflect the current state of the project. This file serves as context for future coding sessions, so it must be accurate and up to date.

## Step 1: Read AGENTS.md
Read the full AGENTS.md file. Understand every section, claim, and reference it makes.

## Step 2: Scan the project
Explore the project structure to verify what AGENTS.md describes:
- List all top-level files and directories
- Check any data directories, scripts, configs, or important subdirectories
- Note any new files, directories, or patterns not mentioned in AGENTS.md
- Verify that files referenced in AGENTS.md still exist and their purpose hasn't changed

## Step 3: Audit each section
For every section in AGENTS.md, verify:
- **Accuracy** — does the description match reality?
- **Completeness** — are there new files, tools, conventions, or patterns not mentioned?
- **Relevance** — is anything outdated, stale, or no longer applicable?

## Step 4: Keep it compact
AGENTS.md is loaded into the LLM context on every session. Do not let it bloat.

- Be concise. One or two sentences per fact is enough.
- Remove exhaustive file listings — mention directories and key files, not every file.
- Remove detailed code examples, tutorials, or how-to guides. Those belong in the repo as separate docs.
- Remove implementation details that are obvious from reading the code.
- Remove historical notes, iteration history, and "why we did X" explanations.
- Prefer structured summaries (tables, bullet lists) over prose paragraphs.
- If a section has more than 5-6 bullets, ask whether all of them are actually useful context for a future session.

## Step 5: Update AGENTS.md
Write the COMPLETE updated file back. Do NOT use diffs or partial edits — write the entire file.

Changes to make:
- Remove anything stale, inaccurate, or bloated
- Add anything new that was discovered
- Fix any misleading descriptions
- Keep the same overall structure and tone if possible
- If the file has no clear structure yet, impose one (Overview, Tech Stack, Key Files, Architecture, Conventions, etc.)

If nothing needs changing, reply with: "AGENTS.md is up to date."
