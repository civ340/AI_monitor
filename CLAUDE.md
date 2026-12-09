---
generated_by: harness-maker
harness_maker_version: 0.66.1
generated_at: '2026-01-01T00:00:00+00:00'
source_template: claude-md/Side.en.md.j2
provenance: official
content_hash: bf9666168ae2df6834fb9d55206a35fce0953b3929fd549b914280466bb8bdc9
---
# CLAUDE.md — Side preset

## Workflow

Four stages: `/hm:research` (optional), `/hm:spec`, `/hm:execute`, `/hm:wrapup`. Each stops when it is done; you type the next, or Maker enters it under its Advance rule. There is no fused workflow command. <!-- @hm:axis-removed -->

## Output Language

> **Output language.** Respond to the user in **en**
> (en→English, ko→Korean, ja→Japanese, others→English fallback) on **every turn** —
> the live chat output and the start/end summary banners, not only the onboarding
> interview. Code, identifiers, file paths, and the persisted deliverable documents
> (PLAN / RESEARCH / REVIEW / SPEC) stay in **English**.
<!-- @hm:output_language -->


## Context discipline


Whatever a tool returns stays in the context for the rest of the session and is re-read on
every later turn. These two habits account for roughly 20% of that carried weight, and both
are free to avoid.

- **Bound what search and inspection return.** `rg` / `grep` / `find` / `ls` / `cat` / `head`
  output enters the context in full. Cap it at the call: prefer the Grep tool's `head_limit`,
  and pipe raw `rg` through `| head -50`. Narrow the pattern before widening the limit. Never
  `cat` a file to find one thing — Read with an offset, or grep for it.
- **Do not re-send a file the context already holds.** `Write` on an existing file requires a
  prior `Read`, so a full-file rewrite puts the body in twice. Use `Edit` for changes to a
  file you have **already read**; `Write` is for new files and for rewrites where most of the
  content actually changes. The gap is widest on large documents (PLAN/SPEC/REVIEW), where one
  rewrite duplicates tens of thousands of characters.



## Project knowledge

To remember or fix a project fact the code does not show, use `/maker`, which reads `.claude/skills/project-knowledge/SKILL.md`: facts go to `.claude/memory/wiki.md`, not host auto-memory (personal preferences only).


## World model

**Maker** (`/maker`): goal, metric, fact, status, resume asks, unnamed or mid-stage; not build/fix. Live-task decisions → its PLAN/SPEC/RESEARCH before replying. Mid-stage asides start `Maker —`, ≤ 6 lines; new work → `## Queued asks`; end ↩ stage·step.


<!-- @hm:user:project-rules -->
<!-- Project-specific rules (coding style, domain terms, agent invocation conventions). Preserved across harness-maker upgrades. -->
<!-- @hm:/user:project-rules -->

<!-- @hm:user:extensions -->
<!-- Free-form CLAUDE.md additions. Preserved across harness-maker upgrades. -->
<!-- @hm:/user:extensions -->
