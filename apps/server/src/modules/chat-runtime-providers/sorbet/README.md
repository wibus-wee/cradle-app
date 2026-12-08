# Sorbet Runtime Provider

This namespace owns the native Sorbet adapter for Chat Runtime. Sorbet is a builtin execution target on both `chat` and `jarvis` surfaces; it uses `@sorbetai/durable` for durable run identity and `@sorbetai/tools-node` for workspace file and shell execution.

## Ownership

- Cradle owns chat sessions, provider targets, credentials, workspace resolution, runtime catalog registration, transcript persistence, and the canonical tool-call vocabulary.
- Sorbet owns run admission, durable journals, model retry/recovery, context assembly, tool execution ordering, and usage facts inside the durable unit.
- The adapter owns only projection between those contracts. It must not write Sorbet journal files outside Cradle's data namespace and must not infer tool identity on the frontend.

## Durable Session Lifecycle

Each Cradle chat session maps to one durable unit file under `CRADLE_DATA_DIR/sorbet-sessions/<encoded-session-id>.jsonl`. The provider keeps one process-local `SorbetSession` attached to that unit while its immutable fingerprint is unchanged.

The fingerprint includes provider, API protocol, base URL, model id, system instructions, workspace root, headers, compatibility options, and a SHA-256 hash of the resolved credential mixed with its credential reference. The raw secret never enters the fingerprint. When the fingerprint changes, the adapter closes the old host session and reopens the same durable unit with the new model/runtime projection, preserving Sorbet's committed journal history. `thinkingLevel` is not part of the fingerprint because Sorbet exposes `setThinkingLevel`; canonical Cradle `none` maps to `off`, and `ultra`/`max` map to `max`.

Tool resources are session-owned. `NodeExecutionEnv` and MCP clients are created before `SorbetSession.open` and are closed with that session, never at the end of an individual turn. Shell commands receive `CRADLE_CHAT_SESSION_ID` and, when available, `CRADLE_WORKSPACE_ID` so Cradle CLI/API subprocesses inherit the correct execution identity.

## Provider And Model Projection

`config.ts` owns the trusted provider-target config shape. `model-registry-bridge.ts` resolves Universal OpenAI/Anthropic endpoints, builds a Pi `Model`/`Provider` pair, injects Cradle credential resolution, and overlays models.dev context, output, cost, modality, and reasoning metadata. Unknown models keep conservative defaults instead of blocking execution.

## Tools

The adapter registers Sorbet's exact built-ins `read`, `write`, `edit`, and `bash`. MCP servers registered by Cradle are connected in this namespace and exposed to Sorbet as `mcp__<server>__<tool>`. `tools/mapper.ts` classifies those exact names into Cradle's stable tool envelope: file reads as `file-read`, writes/edits as `file-diff`, shell execution as `terminal`, bridged MCP calls as `mcp`, and everything else as `generic`.

## Streaming

`streamTurn` starts a durable run with the Cradle `runId` as idempotency key and consumes the run's process-local live event stream. Text and reasoning deltas become AI SDK text/reasoning chunks, tool execution becomes canonical input/output envelopes, model retry notices become runtime warnings, and `model.usage` facts feed Cradle usage accounting. Usage is reported per turn through `reportTurnResult` — one step per committed model response, summed into the turn total — so partial spend is still recorded when a run fails or is cancelled. Live deltas are transient UI evidence; the durable journal remains Sorbet's replayable history. `tool_execution_update` progress events are not projected yet because Cradle has no in-progress tool-output chunk contract.

## Steering

The runtime declares native steering. `steerTurn` projects the Cradle steer message into the live run through Sorbet's `run.steer`, which places the input at the current tool batch boundary as a durable journal fact — it survives process restarts like any other input. If the placement receipt shows the input became a successor `run.accepted` (the active run had already finished), the steer is rejected instead of letting its output stream into a run nobody consumes; Cradle's interaction layer then falls back to the durable front-of-queue path.

## Background Commands

`bash` is backed by `CommandTasks` with a `FileCommandStore` under `CRADLE_DATA_DIR/sorbet-commands/<encoded-session-id>/`. The model can start background commands explicitly (`runInBackground`) or have long foreground commands handed off after the observation window, and manages them through the bash tool's `list`/`status`/`output`/`cancel` actions. On session open, `recover()` settles reparented records from any previous process owner as `unknown` — orphaned work is surfaced, never re-executed. Closing the session retires managed processes rather than leaking them into the workspace.

## Crash Recovery

Sorbet declares `recovery: 'adoptable'` and implements the two contract hooks. `scanInterruptedRuns` reads the durable journal (never executing model work) and correlates open runs to Cradle through the `idempotencyKey` every run was admitted with. `resumeInterruptedRun` continues one orphaned run: live chunks stream as transient progress evidence, while usage totals and transcript parts are rebuilt from committed journal facts — pre-crash and post-resume content merge exactly once, and the projection REPLACES the partial pre-crash transcript rather than appending to it.

Boot orchestration lives in `chat-runtime/es/adoption.ts` and runs before the generic interrupted-run finalization. Sessions open with an explicit `resumeAttemptLimit` of 3: runs exceeding it park, and parked runs are surfaced as failed turns instead of being force-resumed. Adoption is serial, gets exactly one attempt per run ever, and cancelled outcomes project as aborted rather than failed. Recovery provenance (`resumedAttempts`, `recoveredAt`) is recorded in the assistant message metadata under `cradle.recovery` — continuation is visible, never silent.

## Current Gaps

See `GAP.md` for native capabilities that are not yet wired into Cradle, especially approvals, durable crash recovery, plugins, background command tasks, artifact/tool-output stores, and native steering.
