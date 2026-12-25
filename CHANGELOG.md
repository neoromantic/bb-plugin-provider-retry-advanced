# Changelog

## 0.3.0

- **Needs BB 0.52.0 or later** (was 0.46.1). The new `thread/resume` retry relies on BB saying
  `provider_timeout` when a request timed out before the turn started. BB 0.52.0 is the first stable
  version that does; 0.51.0 and older report such a timeout as a generic failure. On an older BB
  stay on 0.2.2; a new install there works from Git with `^0.2.2`, not by name. A Git range of `^0.2.x` does not reach 0.3.0: run
  `bb plugin update provider-retry-advanced --range '^0.3.0'`.
- `unfinishedFollowUp` no longer sends back a turn that was cancelled, or whose last failure was a
  refused Account Pooler sign-in, after a system notification.
- Wait for a sign-in instead of dropping the turn when every enabled Account Pooler account needs
  one. Before, the plugin declined such a turn at once with `pool-unavailable (authentication)` and
  never looked at it again. Now it asks the pool for its account state at each scan, without a model
  call, and continues the turn once when an account is ready, at most five threads per scan. A newer
  turn, your own retry, a hold or a cancel stops it. The account and the time limit are checked right
  before the retry, and nothing is queued for an offline machine (`waiting-for-machine`). The wait survives a plugin
  reload and a BB restart; after 72 hours the turn stays failed with `account-wait-expired`. Part of
  `transportRecovery`; other pool answers are declined as before.
  Known limit: a retry already in BB's queue goes out without another account check. It can go out
  once into a pool that has lost its account again, or after the 72 hours; the turn then fails and a
  person has to continue it. Sign-in expiry and a BB restart during the wait are covered by tests with
  a fake core, not checked on a live BB.
- Retry once a turn that never started because BB's `thread/resume` request to the provider
  session timed out. On a Mac this happens when it wakes for a few seconds, an automation or
  message sends a turn, and it sleeps again before the provider answers; BB then stops the
  turn and the request is rejected with `provider_timeout`. The plugin re-sends it only when
  core rejected that same request with `provider_timeout` for `thread/resume`, no turn started
  and no input was accepted, the failure was a first attempt seen live, and two scans in a row
  ran on time while awake. It reads the turn again right before sending, and a sleep during a
  scan starts the count again. At most one retry per chain; Codex, Claude Code and
  Antigravity (`antigravity-plus`, this case only). The plugin API does not name the timed-out
  request; this follows BB 0.52.0's code.
- The catalog category and overview now come from this repository (`bbMarketplace` in
  `package.json`, `PLUGIN_OVERVIEW.md`).

## 0.2.2

- Read thread events in pages of at most 100. BB 0.52.0 rejects `threads.events.list` with a
  `limit` over 100 (HTTP 400), so every workflow-recovery scan failed and the stall watchdog's
  and follow-ups' tool-item counts could not be read. Each read keeps its window: longer reads
  continue with `beforeSeq` (newest first) or `afterSeq` (oldest first).

## 0.2.1

First public release of the 0.2 line; 0.2.0 was not published.

With an existing registration retained, the armed state, holds and settings are kept, and every new feature below
is **off by default**, so an armed 0.1 install behaves as before until you turn one on
(`bb plugin config provider-retry-advanced set <setting> …`). Scans now list all threads every
minute, not only when one is in `error`.
The Git range `^0.1.0` does not deliver 0.2.x; see the README's existing-installation limitation.

- Resume workflows a restart killed (`workflowRecovery`). A restart of BB, or of the thread's
  host daemon, ends the Claude Code process; BB then marks a workflow that was running in the
  background `stopped`, even when the thread is idle and no turn failed, so nothing resumed it.
  With the setting on, once the thread is idle the plugin sends one agent-only message in the
  same session, with the last turn's model, effort, tier and permission mode, to check that run
  and resume it with `resumeFromRunId`: finished agents come from cache, agents that were
  mid-step run again and can repeat their side effects. The message passes the dispatch hook
  like the retries (hold, cancel of the interrupted turn, user stop, a newer message withdraw
  it, also when queued, and it goes through only if nothing happened on the thread since its
  checks). A killed run counts as resumed only by a later Workflow call with its
  `resumeFromRunId`, never by name; a run whose id could not be read stays in the message, with
  its task id, to be checked first. A workflow whose request chain cannot be read is not sent
  (`workflow-origin-unknown`). Never sent while a workflow is open. Background agents and shell commands a restart killed are not restarted.
- Stalled-turn watchdog (`stallWatchdog`): a running turn quiet for the chosen awake time is
  stopped and continued once.
- Continuation check (`continuationCheck`) and unfinished-request follow-up
  (`unfinishedFollowUp`).
- Docs: background work keeps running after a lost connection, not after a BB restart.
- Packaging: explicit npm file allowlist, pinned BB 0.48.0 builder, rebuilt committed
  artifacts and MIT notice for bundled Zod 4.6.5. Workflow recovery covers Claude
  Code UltraCode `local_workflow` only; no real BB crash test was performed.

## 0.1.2

- Resumes a turn interrupted because the thread's host daemon restarted (for example by a BB update
  or a machine restart), not only when the connection to the machine was lost. It goes through the
  same native host wait and core retry, in the same session. User stops, removed machines and idle
  provider turns are still not resumed; hold or stop a thread before a planned restart to keep it
  paused.
- Known limit, as for every connectivity failure since 0.1.0: stopping a thread that has already
  failed does not prevent recovery, because BB records no stop for it. Use `hold` or `cancel`.
- Packaging: `bun run bundle` keeps the local checkout path out of the shipped source map.

## 0.1.1

- Packaging: ship the built `dist/` in the repository, so BB Git installs load the reviewed bundle.
  No code change.

## 0.1.0

First release. A fork of BB's bundled Provider retry plugin (get-bb/bb, `desktop-v0.46.1`).

- Keeps the bundled overload and subscription-limit retries unchanged.
- Resumes Codex and Claude Code turns that failed because the provider or the thread's machine
  was unreachable, once a probe of the provider API answers again. Scans at load and 60 seconds
  after each scan; no attempt limit, no backoff.
- Continues through core's native retry: same provider session, same model, effort, tier and
  permission mode; accepted input continues with "Please continue.".
- `message.dispatch` hook guards every automatic retry: hold, cancel, no longer failed, or a
  newer failed turn chain withdraw it.
- A fresh install observes until `arm`, so threads that must stay paused can be held first.
- CLI: `status`, `explain`, `retry`, `cancel`, `hold`, `release`, `arm`, `scan`.
