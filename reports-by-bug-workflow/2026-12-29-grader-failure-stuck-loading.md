# Bug Report: Interview Turn Crash and Stuck Loading Indicator on AI Grader Failure

- **Repo:** `owl` (local workspace `c:\Users\ratho\OneDrive\Desktop\sachin\ai\owl`)
- **Branch / Base Commit:** `main` (`dd2625b`)
- **Date:** `2026-12-29`
- **Type:** Bug
- **Status:** Ready for PR

## Prompt

> /bug-report In Owl, if the AI answer grader fails or returns malformed output, the interview turn crashes and leaves the loading indicator stuck. Investigate and fix this.

## Pre-Flight & Triage

- **Repo rules & AI policy:** Checked `.oxfmtrc.json`, `.oxlintrc.json`, and `AGENTS.md`. No `CONTRIBUTING.md` or `SECURITY.md` present; no AI contribution ban.
- **Security check:** Not security-sensitive (reliability / UI state bug).
- **Duplicate check:** Not yet fixed on `main` (`dd2625b`).
- **Path taken:** `0 -> 1 -> 2 -> 3 -> [STOP] -> 4 -> 5 -> 6 -> 7`

## 0. Reproduction

- **Command:** Piped an in-memory `esbuild` (`write: false`) + `node --input-type=module` harness invoking `ChatAgent.prototype.onChatMessage` from unmodified `src/server.ts` with `state = "interviewing"` under both a Workers AI failure and malformed grader JSON (`{ passed: "yes", feedback: "ok" }`).
- **Observed:**

```text
AI error -> CRASHED: Workers AI 503 unavailable
  broadcasts: [{"type":"status","status":"Evaluating your answer..."}]
  clear-status sent?: false
  currentQuestionIndex: 0 answers: 0
malformed output -> CRASHED: Model returned an invalid evaluation response: passed must be a boolean
  broadcasts: [{"type":"status","status":"Evaluating your answer..."}]
  clear-status sent?: false
  currentQuestionIndex: 0 answers: 0
```

- **Expected:** On grader failure or malformed output, `onChatMessage` catches the error, logs it server-side, broadcasts `{ type: "clear-status" }`, returns a graceful retry message via `textMessageStreamResponse`, and leaves `state`, `currentQuestionIndex`, and `answers` unchanged so the user can retry the same question.

## 1. Version & Origin

- **Introducing commit:** `9c2ce6a` (`fixed response and ui and storing the answers of user`) — identified via `git log -L 191,244:src/server.ts`.
- **Affected versions/tags/branches:** Unreleased (no git tags); affects `main` and `origin/main`.

## 2. Dependencies & Codebase Context

- **Callers:**
  - `node_modules/@cloudflare/ai-chat/dist/index.js:304` (`AIChatAgent` calls `this.onChatMessage(...)` without a `catch` block).
  - `src/app.tsx:331-335` and `src/app.tsx:861-875` listen for WebSocket `status` / `clear-status` broadcasts to control `transientStatus`.
- **Callees:** `evaluateAnswerWithContext` (`src/utils/ai.ts:203-259`) -> `runJson` -> `env.AI.run` + `extractJson`.
- **Reused components / conventions:**
  - `textMessageStreamResponse` (`src/server.ts:28-39`).
  - Existing `try/catch` + `clear-status` broadcast pattern from the repository ingestion flow (`src/server.ts:129-189`).
- **Boundary mismatch (expected vs. actual):** `onChatMessage` broadcast `"Evaluating your answer..."` before awaiting `evaluateAnswerWithContext`, with no `try/catch/finally` around the call. Any rejection skipped `clear-status` and crashed the turn instead of completing the stream cleanly.

## 3. What It Affects (Impact)

- **Affected users / flows / endpoints:** Every candidate answer submission during an active interview (`state === "interviewing"`) in `ChatAgent.onChatMessage`.
- **Severity:** High — any transient Workers AI error, rate limit, or malformed grader output crashes the interview turn and leaves the `"Evaluating your answer..."` spinner stuck.
- **Workaround:** None (user must reload/reset the chat session).

## 4. What Was Done (Root Cause & Fix)

- **Root cause:** In `src/server.ts`, the `state === "interviewing"` branch broadcast `{ type: "status", status: "Evaluating your answer..." }` and awaited `evaluateAnswerWithContext(...)` without a `try/catch/finally` guard. When Workers AI failed or `evaluateAnswerWithContext` threw on malformed output, `onChatMessage` rejected unhandled and never broadcast `{ type: "clear-status" }`.
- **Approval Gate notes:** Approved with two constraints: (1) scope the code diff strictly to the `try/catch/finally` block in `src/server.ts` (plus tests), log the underlying error via `console.error`, return a generic retry message without exposing raw error details to the UI, and do not modify `runJson` or `src/utils/ai.ts`; (2) ensure no temporary esbuild repro artifacts remain and save this report under `reports-by-bug-workflow/` at the repo root.
- **Changes made:**
  - `src/server.ts`: Wrapped `evaluateAnswerWithContext` in `try / catch / finally` — logs errors with `console.error`, returns a generic retry message via `textMessageStreamResponse`, and always broadcasts `{ type: "clear-status" }` in `finally` without mutating `answers`, `currentQuestionIndex`, or `state`.
  - `test/test-interview-turn-error.ts`: Added 3 regression tests covering Workers AI throws, malformed grader output, and the valid grader happy path.
- **Signature changes:** None.

## 5. Verification & Compatibility

- **New test:** `test/test-interview-turn-error.ts` (`ChatAgent interview turn grader error handling`) — observed 2/3 failing before the fix (`Workers AI 503 unavailable` and `passed must be a boolean` unhandled rejections) and 3/3 passing after the fix.
- **Full suite / checks:**
  - `node --test test/test-interview-turn-error.ts test/test-evaluate-answer.ts test/test-github-filter.ts` — 9/9 tests pass (0 failures).
  - `npm run check` (`oxfmt --check . && oxlint src/ && tsc`) — exits 0 after formatting.
- **Caller & error-handling compatibility:** `AIChatAgent` now always receives a valid `Response` stream from `onChatMessage` during interviewing turns instead of an unhandled rejection, and `src/app.tsx` always receives `clear-status` to dismiss `transientStatus`. No existing function signatures or return types changed.
- **CI runtime / test-runner check:** `.github/workflows/sanity-check.yml` runs on `ubuntu-24.04` with `actions/setup-node@v3` (unpinned default Node) and executes `npm run check` (`oxfmt --check . && oxlint src/ && tsc`). Production Workers target `wrangler.jsonc` (`compatibility_date: "2026-06-11"`, `nodejs_compat`). Local tests verified on Node `v26.8.1` (`node --test` native TS execution; if wired into CI later, pin Node >=22.6 or use a TS loader).
- **Backport needed:** Not needed (unreleased; `main` / `origin/main` only).

## 6. Generated PR Description

````markdown
## Summary

Prevent Owl's interview turn from crashing and leaving the `"Evaluating your answer..."` loading indicator stuck when the AI answer grader throws or rejects malformed output. Wrapping the grader call in `try / catch / finally` ensures `clear-status` is always broadcast, logs the underlying error server-side, returns a generic retry prompt, and preserves interview progress so the user can resubmit their answer.

## Reproduction

```sh
node --test test/test-interview-turn-error.ts
```
````

Before the fix, both failure cases (Workers AI error and malformed `{ passed: "yes", feedback: "ok" }` grader output) rejected unhandled out of `ChatAgent.prototype.onChatMessage` without broadcasting `{ type: "clear-status" }`.

## Root Cause

In `src/server.ts` (`ChatAgent.onChatMessage`, `state === "interviewing"`), `{ type: "status", status: "Evaluating your answer..." }` was broadcast before awaiting `evaluateAnswerWithContext(...)` with no `try / catch / finally` guard. Because `@cloudflare/ai-chat`'s `AIChatAgent` does not catch errors thrown by `onChatMessage`, any Workers AI outage or grader schema validation error crashed the turn and skipped `{ type: "clear-status" }`, leaving `transientStatus` stuck in `src/app.tsx`.

## Changes

- `src/server.ts`: Wrapped `evaluateAnswerWithContext` in `try / catch / finally` to log errors via `console.error`, return a generic retry message via `textMessageStreamResponse`, and always broadcast `{ type: "clear-status" }` in `finally` without advancing `currentQuestionIndex` or mutating `answers`/`state`.
- `test/test-interview-turn-error.ts`: Added regression tests verifying Workers AI throws, malformed grader output, and the valid grader happy path.
- Reused `textMessageStreamResponse` and the existing `clear-status` WebSocket protocol instead of introducing new abstractions.
- Preserved all existing public/shared function signatures.

## Testing

- Added `ChatAgent interview turn grader error handling` (3 tests) in `test/test-interview-turn-error.ts` (verified 2 failing before fix, 3/3 passing after).
- Ran `node --test test/test-interview-turn-error.ts test/test-evaluate-answer.ts test/test-github-filter.ts` (9/9 passing) and `npm run check` (`oxfmt --check . && oxlint src/ && tsc` — all checks passing).

## Compatibility

- **Breaking changes:** None
- **Backport consideration:** N/A (unreleased; `main` / `origin/main` only)

```

## 7. Skill Retrospective (For Iterating on This Skill)

- **Where the workflow helped:** Requiring a live reproduction on the real `ChatAgent.onChatMessage` path (and a failing-before-fix test) verified both failure modes (Workers AI error + malformed output) and confirmed state preservation (`state`, `currentQuestionIndex`, `answers`) as well as server-side logging without leaking raw error details.
- **Where the agent got stuck or went vague:** Importing `src/server.ts` directly in Node failed initially because of `@callable()` decorators and `cloudflare:workers` / `agents` imports, requiring an in-memory `esbuild` bundle with `import.meta.resolve("ai")`.
- **Suggested skill tweak:** None.
```
