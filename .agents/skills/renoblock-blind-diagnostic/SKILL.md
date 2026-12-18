---
name: renoblock-blind-diagnostic
description: >-
  Run clean, uncontaminated Renoblock blind usability diagnostics, Phase B/C tool re-tests,
  or zero-preset free exploration experiments using scripts/diag-runner.mjs and /swarm.
  Use when testing AI comprehension, renovation tool ergonomics, lock behavior, or visual
  blind spots without leaking workspace context anchors.
---

# Renoblock Blind Diagnostic & Re-Test Runbook

## 1. Strict Isolation Checklist
1. **Use `/swarm` (NEVER `invoke_subagent`)** for blind workers so `SessionStart` hooks do not inject workspace Context Anchors or git snapshots.
2. **Neutralize spoilers**: Use a neutral swarm title (no `"diagnostic"` / `"blind test"`) and, for comprehension tests, anonymize the file as `build.litematic` in an isolated `temp/diag_runs/<run_id>/` directory.
3. **Hard sandbox boundary**: Brief workers to read ONLY their own workdir and never inspect `docs/`, `packages/`, `scripts/`, `runs/`, or other `temp/` folders.

## 2. Two Modes
- **Tool/Lock Re-Test Mode**:
  1. Initialize with `node scripts/diag-runner.mjs init --build <path> --workdir <dir> --name <label> [--ground-y <n>]` (pass `--no-api-doc` for zero-tool Stage 1 visions).
  2. Workers use `slice`, `locks`, `probe`, `view`, and `run` (all auto-logged to `diag_trace.jsonl`).
- **Zero-Preset Free Exploration Mode**:
  1. Provide ONLY `build.litematic` + minimal read-only `raw_loader.mjs` (desensitized BE/entity metadata only; no skeleton, probe, or pre-rendered cards) and a realistic vague player prompt.
  2. Independently fact-check every major claim against raw voxels before Round 2 reflection.

## 3. Mandatory Park-Before-Kill & Visual QA Gate
1. After workers submit Round 1, **DO NOT `kill` them** — leave them `waiting` (zero token cost).
2. Run a read-only visual QA pass (`flash` subagent) on all renders + check `diag_trace.jsonl` telemetry, and present visual comparison carousels to the user first so they can spot defects directly.
3. Run Round 2 debrief covering **(a) comprehension experience**, **(b) user-circled defects / blind spots**, and **(c) tool & lock friction** while workers retain full live memory, then `kill` workers cleanly once debrief completes.
