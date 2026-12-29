# Bug Report: Clear Button Leaves Stale Durable Object Interview State

- **Repo:** `owl`
- **Branch / Base Commit:** `main` (`dd2625b`)
- **Date:** `2026-12-29`
- **Type:** Bug
- **Status:** Ready for PR

## Prompt

> In Owl, clicking the Clear button resets the chat UI, but pasting a new GitHub URL afterward gets treated as an answer to the old interview instead of starting a new analysis. Investigate and fix this.

## Pre-Flight & Triage

- **Repo rules & AI policy:** Checked `.oxfmtrc.json`, `.oxlintrc.json`, and `AGENTS.md` (mandatory `PROMPTS.md` logging rule). No `CONTRIBUTING.md`, `SECURITY.md`, or AI-contribution ban present.
- **Security check:** Not security-sensitive (client/server state-reset bug; rate-limit keys `ingestCount` and `lastIngestAt` are preserved on Clear so cost controls cannot be bypassed).
- **Duplicate check:** Not yet fixed in `git log` or working tree (`f5abc4d` intentionally gated URL ingestion on `state !== "interviewing"`).
- **Path taken:** `0 -> 1 -> 2 -> 3 -> [STOP] -> 4 -> 5 -> 6 -> 7`

## 0. Reproduction

- **Command:** Throwaway `node --input-type=module` script bundling unmodified `src/server.ts` with `esbuild`, seeding Durable Object storage with `state: "interviewing"` and an old interview, calling `agent.resetTurnState()` and `agent.messages = []` (matching `AIChatAgent`'s `CF_AGENT_CHAT_CLEAR` handler), and then calling `agent.onChatMessage(() => {})` with `"https://github.com/acme/new-repo"`.
- **Observed:**
  - `After Clear -> storage state: interviewing`
  - `Broadcasts: [{"type":"status","status":"Evaluating your answer..."},{"type":"clear-status"}]`
  - `Storage state after pasting new URL: completed`
  - `Recorded answers: [{"questionId":"q1","userText":"https://github.com/acme/new-repo","evaluation":"That is a URL, not an answer to Old repo Q1.","passed":false}]`
- **Expected:** Clicking Clear resets Durable Object interview state to `"idle"` (clearing `repoMap`, `questions`, `currentQuestionIndex`, and `answers` while preserving `ingestCount` and `lastIngestAt`), so pasting a new GitHub URL enters the repository ingestion pipeline (`"Fetching repository..."`).

## 1. Version & Origin

- **Introducing commit:** `f5abc4d` (`Fix high-severity issues: interview reset on URL, question crash, abuse/cost caps`), which added `if (githubRepo && state !== "interviewing")` in `src/server.ts` without resetting Durable Object interview state when chat history is cleared.
- **Affected versions/tags/branches:** `main`, `origin/main` (no release tags; full non-shallow git history).

## 2. Dependencies & Codebase Context

- **Callers:**
  - `src/app.tsx:725` (`Clear` button `onClick={clearHistory}` from `useAgentChat`) sends `CF_AGENT_CHAT_CLEAR` over WebSocket.
  - `node_modules/@cloudflare/ai-chat/dist/index.js:339-355` (`AIChatAgent` `onMessage` wrapper) handles `event.type === "clear"` by calling `this.resetTurnState()`, deleting `cf_ai_chat_agent_messages`, clearing `this.messages`, and broadcasting `CF_AGENT_CHAT_CLEAR`.
- **Callees:**
  - `ChatAgent.resetTurnState()` calls `super.resetTurnState()`, `this.ctx.storage.delete(["repoMap", "questions", "currentQuestionIndex", "answers"])`, `this.ctx.storage.put("state", "idle")`, `this.broadcast(JSON.stringify({ type: "clear-status" }))`, and `this.ctx.waitUntil?.(reset)`.
  - `ChatAgent.onChatMessage()` awaits `this.pendingReset` in a `while` loop before reading `this.ctx.storage.get("state")`.
- **Reused components / conventions:** Reused `AIChatAgent.prototype.resetTurnState()` (`protected resetTurnState(): void`) and the existing `{ type: "clear-status" }` WebSocket broadcast consumed by `src/app.tsx:337-339`.
- **Boundary mismatch (expected vs. actual):** `AIChatAgent`'s `CF_AGENT_CHAT_CLEAR` handler cleared SQLite chat messages and `this.messages`, but `ChatAgent` stored interview state separately in `this.ctx.storage` (`state`, `repoMap`, `questions`, `currentQuestionIndex`, `answers`), leaving `state === "interviewing"` stale after Clear.

## 3. What It Affects (Impact)

- **Affected users / flows / endpoints:** Every Owl user who clicks **Clear** during an active interview and pastes a new GitHub repository URL in the same browser session.
- **Severity:** High — breaks the primary "Clear and analyze a new repository" flow by treating the new URL as an interview answer against the previous repository.
- **Workaround:** Clearing `localStorage` (`owl.sessionId`) or opening a new private browser window to obtain a fresh Durable Object session.

## 4. What Was Done (Root Cause & Fix)

- **Root cause:** `AIChatAgent` intercepts `CF_AGENT_CHAT_CLEAR` in its constructor-wrapped `onMessage` handler, deleting persisted chat messages and calling `this.resetTurnState()`, without clearing custom Durable Object storage keys. Because commit `f5abc4d` gated repository ingestion on `state !== "interviewing"`, the stale `state: "interviewing"` key caused any GitHub URL sent after Clear to enter the answer-grading branch.
- **Approval Gate notes:** Approved with three guardrails:
  1. Scope fix to overriding `resetTurnState()` and awaiting `pendingReset` in `src/server.ts` (plus tests); log storage-reset failures inside the async task (no unhandled rejection in `waitUntil`) and clear `pendingReset` by identity in `finally`; do not modify `src/app.tsx`.
  2. Assert in tests that interview keys are cleared (`state === "idle"`, `repoMap`/`questions`/`currentQuestionIndex`/`answers` deleted), rate-limit keys (`ingestCount`, `lastIngestAt`) are preserved, `clear-status` is broadcast, and an immediate `onChatMessage` with a GitHub URL after `resetTurnState()` enters ingestion instead of grading.
  3. Record the installed `@cloudflare/ai-chat` version (`0.9.3`) and document the coupling risk if a future library version calls `resetTurnState()` outside `CF_AGENT_CHAT_CLEAR`.
- **Changes made (`git diff --stat`):**

```text
 PROMPTS.md          | 167 ++++++++++++++++++++++++++++++++++++++++++++++++++++
 src/server.ts       |  58 ++++++++++++++++--
 src/utils/ai.ts     | 101 +++++++++++++++++++++++++++----
 src/utils/github.ts |   8 +--
 4 files changed, 315 insertions(+), 19 deletions(-)
```

_(Note: The working tree also contains prior uncommitted bug-fix edits in `src/server.ts`, `src/utils/ai.ts`, and `src/utils/github.ts`; this fix added +29/-0 lines in `src/server.ts` and created `test/test-clear-interview-state.ts`.)_

- **Change summary:**
  - `src/server.ts`: Added `private pendingReset: Promise<void> | null = null`, overrode `protected override resetTurnState(): void` to call `super.resetTurnState()`, asynchronously delete `["repoMap", "questions", "currentQuestionIndex", "answers"]`, set `"state"` to `"idle"`, broadcast `clear-status`, log any storage error via `console.error`, clear `pendingReset` by identity in `finally`, and register the promise with `this.ctx.waitUntil?.(reset)`. Added `while (this.pendingReset) { await this.pendingReset; }` at the start of `onChatMessage`.
  - `test/test-clear-interview-state.ts`: Added 3 regression tests covering storage reset & rate-limit preservation, awaiting in-flight reset before immediate GitHub URL ingestion, and resilience to storage-reset failures and back-to-back Clear calls.
- **Signature changes:** None (`protected override resetTurnState(): void` matches `AIChatAgent`'s existing `protected resetTurnState(): void` signature; `onChatMessage` signature is unchanged).

## 5. Verification & Compatibility

- **New test:** `test/test-clear-interview-state.ts` (`ChatAgent Clear (resetTurnState) interview reset` — 3 tests).
  - Before fix: `node --test test/test-clear-interview-state.ts` -> **0 pass, 3 fail** (`state` remained `'interviewing'`; immediate GitHub URL broadcast `'Evaluating your answer...'` instead of `'Fetching repository...'`; no reset logged on failure).
  - After fix: `node --test test/test-clear-interview-state.ts` -> **3 pass, 0 fail**.
- **Full suite / checks:**
  - `node --test test/test-clear-interview-state.ts test/test-interview-turn-error.ts test/test-evaluate-answer.ts test/test-github-filter.ts` -> **12 pass, 0 fail** (5 suites).
  - `npm run check` (`oxfmt --check . && oxlint src/ && tsc`) -> **exit 0** (0 errors, 0 warnings).
- **Caller & error-handling compatibility:**
  - `src/app.tsx:725` (`clearHistory`) requires no changes; `clear-status` broadcast is already handled by `src/app.tsx:337-339`.
  - Storage failures during `resetTurnState()` are caught and logged via `console.error` inside the async task (no unhandled rejection in `waitUntil`), and `pendingReset` is cleared by identity in `finally` so neither failed nor back-to-back Clear calls can wedge `onChatMessage`.
  - **Library coupling note (`@cloudflare/ai-chat@0.9.3`, exact-pinned in `package.json`):** In `@cloudflare/ai-chat@0.9.3` (`node_modules/@cloudflare/ai-chat/dist/index.js:340`), `resetTurnState()` is only invoked by the `event.type === "clear"` (`CF_AGENT_CHAT_CLEAR`) handler. If a future upgrade of `@cloudflare/ai-chat` begins calling `resetTurnState()` outside `CF_AGENT_CHAT_CLEAR` (for example on error recovery or turn cancellation), this override would unintentionally wipe an active interview; upgrading `@cloudflare/ai-chat` should re-verify all `resetTurnState()` call sites or migrate to a dedicated clear lifecycle hook if the SDK adds one.
- **CI runtime / test-runner check:**
  - `.github/workflows/sanity-check.yml` runs `ubuntu-24.04` with `actions/setup-node@v3` (no explicit `node-version` pinned; runs `npm install` and `npm run check`, not `node --test`).
  - `wrangler.jsonc` targets `compatibility_date: "2026-06-11"` with `compatibility_flags: ["nodejs_compat"]`.
  - Local test execution verified on Node `v26.8.1` (native TypeScript type-stripping supports `node --test test/*.ts` directly; if CI ever runs `node --test` directly on `.ts` files, pin Node >= 22.6).
- **Backport needed:** Not needed (single `main` branch, no release tags).

## 6. Generated PR Description

<!-- PR description start -->

## Summary

Fix a bug where clicking the **Clear** button reset the chat UI and SQLite message history but left stale Durable Object interview state (`state: "interviewing"`, `repoMap`, `questions`, `currentQuestionIndex`, `answers`), causing any GitHub URL pasted afterward to be graded as an answer to the old interview instead of starting a new repository analysis.

## Reproduction

```sh
node --test test/test-clear-interview-state.ts
```

Before the fix, invoking `resetTurnState()` (as `AIChatAgent` does on `CF_AGENT_CHAT_CLEAR`) left `storage.get("state") === "interviewing"`, and an immediate `onChatMessage` with `https://github.com/acme/new-repo` broadcast `"Evaluating your answer..."` instead of `"Fetching repository..."`.

## Root Cause

`AIChatAgent` (`@cloudflare/ai-chat@0.9.3`) intercepts `CF_AGENT_CHAT_CLEAR` in its constructor-wrapped `onMessage` handler, deleting `cf_ai_chat_agent_messages` and calling `this.resetTurnState()`, without clearing custom Durable Object storage keys. Because commit `f5abc4d` gated repository ingestion on `state !== "interviewing"` in `src/server.ts`, the stale `state: "interviewing"` value routed subsequent GitHub URLs into the answer-evaluation branch.

## Changes

- `src/server.ts`: Overrode `protected override resetTurnState(): void` on `ChatAgent` to call `super.resetTurnState()`, delete interview keys (`repoMap`, `questions`, `currentQuestionIndex`, `answers`), set `state` to `"idle"` (preserving rate-limit keys `ingestCount` and `lastIngestAt`), broadcast `clear-status`, log any storage error via `console.error` (no unhandled rejection in `waitUntil`), clear `pendingReset` by identity in `finally`, and register the task with `this.ctx.waitUntil?.(...)`. Awaited `this.pendingReset` in a `while` loop at the start of `onChatMessage`.
- `test/test-clear-interview-state.ts`: Added 3 regression tests covering interview-key clearing, rate-limit preservation, `clear-status` broadcast, awaiting in-flight reset before GitHub URL ingestion, and storage-error / back-to-back Clear resilience.
- Reused `AIChatAgent.prototype.resetTurnState()` and the existing `clear-status` WebSocket broadcast instead of introducing new RPC endpoints or UI changes.
- Preserved all existing public/shared function signatures.

## Testing

- Added `ChatAgent Clear (resetTurnState) interview reset` (3 tests) in `test/test-clear-interview-state.ts` (verified 3/3 failing before fix, 3/3 passing after).
- Ran `node --test test/test-clear-interview-state.ts test/test-interview-turn-error.ts test/test-evaluate-answer.ts test/test-github-filter.ts` — 12/12 passing.
- Ran `npm run check` (`oxfmt --check . && oxlint src/ && tsc`) — exit 0.

## Compatibility

- **Breaking changes:** None.
- **Library coupling note:** `@cloudflare/ai-chat` is exact-pinned to `0.9.3` in `package.json`, where `resetTurnState()` is only invoked by the `CF_AGENT_CHAT_CLEAR` handler. When upgrading `@cloudflare/ai-chat`, verify that `resetTurnState()` is not invoked outside chat clear (otherwise an active interview could be wiped).
- **Backport consideration:** Not needed (single `main` branch, no release tags).

<!-- PR description end -->

## 7. Skill Retrospective (For Iterating on This Skill)

- **Where the workflow helped:** Inspecting `node_modules/@cloudflare/ai-chat/dist/index.js` during Step 2 revealed that `AIChatAgent` intercepts `CF_AGENT_CHAT_CLEAR` before subclass `onMessage` and calls `this.resetTurnState()`, leading to a server-only fix with zero client changes and no client/server race.
- **Where the agent got stuck or went vague:** The first run of the new ingestion test mocked `generateQuestions` as returning a bare array instead of `{ questions: [...] }`, which the test immediately caught.
- **Suggested skill tweak:** None.
