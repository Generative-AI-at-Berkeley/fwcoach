# 0014: Collector ships with a bundled Node runtime as a per-user LaunchAgent

- Status: proposed
- Date: 2026-12-06
- Deciders: AG-1 owner

## Context

ADR 0001 left open how the Jamf package carries Node: a bundled runtime, or
a bundler that embeds one into a single file. The collector needs
`node:sqlite` (ADR 0013), two runtime dependencies (pino, zod), and read
access to each engineer's harness data under their home folder.

A single-file build means adding esbuild and Node's single executable
application support, which Node still marks as in development. A bundled
runtime needs no new build tooling and runs the same `dist` the tests run.

## Decision

- The `.pkg` installs a pinned official Node 24 LTS binary and the built
  collector (its `dist` plus production `node_modules` from `pnpm deploy`)
  under `/Library/Application Support/fwcoach/`.
- launchd runs it as a per-user LaunchAgent
  (`/Library/LaunchAgents/com.fwcoach.collector.plist`), so each engineer's
  collector runs as that engineer, reads only their files and needs no root.
- `stateDir` is `~/Library/Application Support/fwcoach/state` and logs go to
  `~/Library/Logs/fwcoach/collector.log`. launchd does not expand `~` in a
  plist, so the plist runs a small launcher script installed next to Node,
  which builds both paths from `HOME` and then runs `fwcoach run`.
- Jamf delivers configuration as the plist's environment variables
  (`FWCOACH_*`, see `packages/collector/src/config.ts`), and the registration
  credential as a file whose path is `FWCOACH_REGISTRATION_CREDENTIAL_PATH`.
- The package is signed with a Developer ID Installer certificate, notarized,
  and attested in the release workflow.

## Consequences

- About 100 MB on disk, most of it the Node binary.
- Upgrading Node is a package release, so Node security fixes ship with the
  collector's own release cadence.
- A machine with several users runs one collector per logged-in user, each
  with its own device registration.
- The registration credential file must be readable by the engineer's
  account, because the collector does not run as root.
- Installing the package replaces the plist, including the values Jamf
  wrote into it. Jamf has to write them again after every install or upgrade.
