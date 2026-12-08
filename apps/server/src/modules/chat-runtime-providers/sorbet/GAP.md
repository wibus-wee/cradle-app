# Sorbet Integration Gaps

This file tracks native Sorbet capabilities that exist in `0.1.0-alpha.41` but are not yet represented in Cradle's runtime contract or UI. Do not treat these as accidental omissions; each needs an explicit ownership decision before implementation.

| Area | Native Sorbet surface | Current Cradle status | Priority |
|---|---|---|---|
| Tool approvals | `ToolPermissionPolicy`, approval resolver, exact-action grants, full-access grants | Runs with `allow` + `not-required`; Cradle approval UI is not bridged | High |
| Crash/process recovery | durable journal adoption, `resumeInterruptedRun`, continuation replay plans | **Wired**: boot-time adoption scans streaming Cradle runs against the journal, resumes orphans serially, replaces partial transcripts with journal-authoritative projections, records provenance in message metadata, and finalizes parked/failed resumes as interrupted | Done |
| Steering/follow-up | `steerRun`, `followUpRun`, queued input placement | **Wired**: native `steerTurn` redirects the live run; successor-run placements are rejected so no output is ever orphaned | Done |
| Background command tasks | `CommandTasks`, command task definitions, managed background execution | **Wired**: `CommandTasks` + `FileCommandStore` under Cradle's data namespace; model self-manages via bash list/status/output/cancel. Cradle-side UI projection and `cancelRuntimeTask` bridging remain open | Medium |
| Plugin platform | `@sorbetai/plugins`, object capabilities, plugin records | Not projected; Cradle plugin/MCP registry is only adapted as MCP tools | Medium |
| Artifact store | Sorbet artifact tool and `ToolOutputFileStore` | Not wired; large tool output uses Sorbet defaults without Cradle-owned storage policy | Medium |
| Conversation recovery | `conversationEntries`, journal cursors, durable history projection | Cradle transcript remains authoritative; Sorbet history is not used for hydration | Medium |
| Runtime settings UI | permission policy, cache retention, compaction, retry policy, steering modes | Static provider defaults only; no session runtime-settings schema yet | Low |
| Usage/provider totals | Sorbet session usage snapshots and provider usage entries | Per-turn `model.usage` is projected; cumulative provider totals are not exposed | Low |
| Subagents/child collaboration | Unit tree and child sessions | Not exposed as Cradle provider threads or subagent tool kinds | Low |

## Approval design note

Sorbet has a richer exact-action permission model than Cradle's current generic approval payload. A correct integration should map Sorbet approval requests into Cradle's interaction contract without reducing every decision to a binary allow/deny too early, and should persist exact-action grants in Sorbet rather than duplicating them in Cradle.

## Recovery design note

Reopening the same durable unit preserves journal history. Effect replay is not the risk: Sorbet never re-executes committed tool effects, interrupted model requests resume with `resumeAttemptLimit`, and overrun runs park instead of looping. The real decision is semantic — whether Cradle *wants* the interrupted run to continue.

### Correlation model

Every Sorbet run started by this adapter carries the Cradle `runId` as its `idempotencyKey`. After a server restart, Cradle's in-memory run is gone (the write fence stays `streaming` forever), but the Sorbet journal still knows the run and its terminal state. Correlation is therefore exact and one-directional: a Sorbet run is adoptable only while its idempotency key references a Cradle run that never reached a terminal fact.

### Adoption policy

- **Trigger: lazy, per-session.** No boot-time sweep. The first activity on a session after restart (resume/hydration or a new turn) checks the durable unit for non-terminal runs.
- **Adopt only orphaned runs.** If the journal shows the run as interrupted (no terminal fact) and the Cradle fence for that `runId` is non-terminal, adoption is safe: the user never saw an outcome. Runs the user cancelled are already `cancelled` in the journal and are never adopted. Runs Sorbet parked (`resumeAttemptLimit` exceeded) surface as failed turns rather than silently resuming.
- **Reconstruction, not replay.** Adoption creates a Cradle recovery run that consumes `resumeInterruptedRun`'s live event stream into the existing assistant draft message, then finalizes the fence normally. `CommandTasks.recover()` has already settled orphaned background commands as `unknown` — the model sees that state and decides how to proceed, so no silent side effects.
- **Contract work required.** The provider contract needs a recovery hook (e.g. `adoptInterruptedRuns`) plus a fence-reading API in the turn executor. This is contract-level work and should land as its own reviewed change, not inside adapter maintenance.

### Implementation status

The contract landed as `recovery: 'adoptable'` + `scanInterruptedRuns`/`resumeInterruptedRun`, with boot orchestration in `es/adoption.ts`. Adoption gets exactly one attempt per run: a deterministic resume failure finalizes the turn as interrupted rather than risking a streaming-forever zombie. Guardrails: `resumeAttemptLimit: 3` on session open (parked runs surface as failed turns, never auto-reset), serial adoption to avoid provider stampedes, and journal-summed usage so post-crash spend is recorded exactly once. Remaining open edges: mid-adoption live SSE publishing (progress currently lands through checkpoints and terminal events), the boot-adoption vs user-turn race documented in `es/adoption.ts`, and crash-loop counting across settlement-phase crashes noted below.
