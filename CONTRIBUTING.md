# Contributing to Agentic Browser MCP

This is an **independent fork of Chrome DevTools MCP**, maintained at
[YarikMix/agentic-browser-mcp](https://github.com/YarikMix/agentic-browser-mcp).
Open issues and pull requests here, targeting `main`; this fork is not a
read-only mirror and does not accept contributions through Chromium Gerrit.
For vulnerabilities, follow [SECURITY.md](SECURITY.md), not a public bug report.
Do not include browser profiles, credentials, private URLs or raw traces.

## Source and scope

The public source baseline is upstream tag `chrome-devtools-mcp-v1.17.0`,
mirror commit `926947a31681253ff8630990582988e2a820ab73`, with DevTools
`GitOrigin-RevId` `f14b7ed8316b705bad7ebb14df8ef3a85f00ac85`.
Upstream development remains in
[DevTools Frontend `for_agents`](https://chromium.googlesource.com/devtools/devtools-frontend/+/main/for_agents);
its [GitHub mirror](https://github.com/ChromeDevTools/chrome-devtools-mcp)
and [contribution guide](https://chromium.googlesource.com/devtools/devtools-frontend/+/main/docs/contributing/README.md)
are public provenance, not this fork's issue or delivery routes.
Existing copyright, licenses and upstream changelog entries must be preserved.

The installation boundary is API 2 and GN `out/Default/gen/src` only. The new
managed root is `~/.local/share/agentic-browser-omp`; never inspect, import or
change old stores, journals or client sessions. Initial installation requires
an explicit candidate profile. Generic routes must already be absent or disabled
by their owner; never enable, disable or remap another route automatically.
Keep the shared tab-ownership registry unchanged. Live transition prerequisites
are operator verification, not fixture evidence. Recover interrupted current-format
apply with the same verified candidate; regressions require a new reviewed release,
not a retained rollback.

Start with the [architecture and test index](docs/architecture.md).
Read the [fork contract map](docs/fork-differences.md) before changing tools,
page ownership, cancellation, network interception, OMP integration or packaging.
Update the affected contract and consumer-visible tests together. Use a failing
focused test, the smallest complete implementation, then a passing test.
Do not relax grants, approval, privacy defaults or test assertions to obtain green CI.

## Development and validation

Use an isolated branch/worktree; leave user profiles, installed releases and
shared Chrome untouched. The runtime package, `chrome-devtools-mcp` server bin
and OMP IDs are retained; the command client, daemon and external server factory
are removed. The package version is `1.17.0`. No npm, registry or plugin-store publication.
The root package is private; `npm pack` is used only to stage the CI artifact.

Full sync/build/gen, GN and their component stages run in GitHub Actions on
Ubuntu x64 with Node 24 and Bun, **not on Mac**. Build uses this fork's source
inside the pinned DevTools fixture, not a clean upstream replacement or an old
output directory. CI checks generated-file cleanliness, formatting, npm layout,
GN manifest coverage, four GN shards (serial within each), Doctor and OMP tests.
See [upstream-upgrade](docs/upstream-upgrade.md) for commands and evidence.
A missing runner or unexecuted check is not a pass.

When schemas/flags change, generate references and metrics in CI; do not hand-edit
generated outputs. Review only the permitted generated diff, commit the source
changes and recheck a clean SHA. Lighthouse's bundle and notices come from the
pinned DevTools `front_end/third_party/lighthouse` tree; keep them synchronized
and review `src/third_party/lighthouse-devtools-mcp-bundle.d.ts` when types change.

## Review and delivery

A PR must describe the source baseline, affected fork contracts, commands and
exit statuses, applicable RED/GREEN evidence, and any unverified live behavior.
An independent review and successful CI are required before delivery.
Upstream is a source donor, not a compatibility target. Its Gerrit/tag helpers,
startup npm update checker and inherited skills are removed. Do not restore
excluded subsystems or old paths without a separate request. Removed upstream
client/registry manifests must not be replaced with a fictitious fork npm package.

The eval runner keeps independent scenarios and does not load a skill by default.
An optional `--skill-path /absolute/path/to/skill.md` prepends that explicit file;
a missing file fails the scenario. The former `--include-skill` mode is removed.
Eval invokes an external model and browser; run it only with explicit approval.

In parallel, a clean checkout of the same trusted `main` SHA runs
`marketplace:release`, `marketplace:check -- --require-version` and
`marketplace:tracked`. Generated `plugins/chrome-devtools/{server,omp,SOURCE.md}`
are not committed. Upload requires all checks and `verify` to succeed in the
same run attempt. A package-only rerun cannot reuse earlier checks.
Actions delivers `agentic-browser-mcp-<full SHA>.tar.gz`
containing `chrome-devtools/`, plus `SHA256SUMS` and `source.txt`.
Install only after the [README verification steps](README.md#получить-и-проверить-пакет-actions).
A checkout alone cannot be installed as a built plugin. Live OMP activation and
browser acceptance are separate checks, not implied by browserless CI.
