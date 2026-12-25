## What you get

An unofficial fork of the Provider retry plugin bundled with BB. It keeps the bundled retries after provider overloads and subscription limits, and picks up failed Codex and Claude Code turns in three more cases:

- **Lost connectivity.** When the provider or the thread's machine is reachable again, the turn continues in the same session with the same model and settings. It checks every 60 seconds and has no attempt limit.
- **Account Pooler needs a sign-in.** When every enabled account needs one, the turn waits up to 72 hours and continues once after someone signs an account in. At most five threads continue per check.
- **The session did not resume in time.** When BB's request to resume the provider session timed out before the turn started, the turn is retried once. This case also covers Antigravity.

## Optional recovery

Each of these is off by default:

- `workflowRecovery` asks Claude Code to resume an UltraCode workflow that a BB restart killed. Interrupted steps can repeat their side effects.
- `stallWatchdog` stops and continues a silent turn once.
- `continuationCheck` sends one follow-up when a resumed turn only promises to continue.
- `unfinishedFollowUp` sends back a failed request that later notifications pushed aside.

## Before you start

Requires BB 0.52.0 or later. Disable the bundled Provider retry first and run only one of the two. A fresh install only observes until you run `bb provider-retry-advanced arm`; hold any thread that must stay paused before that.

It makes no model calls to check whether it can retry. A tool call interrupted by a lost connection can have an unknown outcome. Recovery is tested with synthetic fixtures, not with a real BB crash.

[Install and commands](https://github.com/neoromantic/bb-plugin-provider-retry-advanced#readme) · [How the checks work](https://github.com/neoromantic/bb-plugin-provider-retry-advanced/blob/main/docs/how-it-works.md) · [Changelog](https://github.com/neoromantic/bb-plugin-provider-retry-advanced/blob/main/CHANGELOG.md)
