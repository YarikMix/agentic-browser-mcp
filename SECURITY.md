## Security policy

Agentic Browser MCP is an independent fork, not a Google or Chromium service.
Report fork security issues privately through
[GitHub private vulnerability reporting](https://github.com/YarikMix/agentic-browser-mcp/security/advisories/new)
if enabled. If that route is unavailable, open a minimal
[issue](https://github.com/YarikMix/agentic-browser-mcp/issues) asking for a private
contact; do not post vulnerability details, credentials, traces or private URLs.
No response-time or bounty commitment is made. Confirmed upstream-only issues
can be reported through the
[upstream security policy](https://github.com/ChromeDevTools/chrome-devtools-mcp/security/policy).
Original upstream copyright and licenses remain in place.

### Privacy

Direct server startup retains upstream defaults: usage statistics may be sent
to Google and performance analysis may query CrUX with URLs from traces. Pass
`--usageStatistics=false --performanceCrux=false` to disable both. OMP retains
its own restrictions and managed profile; this migration does not change runtime
defaults. Browser content, screenshots, traces and expanded tool output can
contain private information. Tab ownership is coordination, not a sandbox, and
does not isolate cookies or browser-global actions.

API 2 installs only into `~/.local/share/agentic-browser-omp`, without reading,
importing or modifying the old private store. This separation is not a second tab
ownership registry: `DEFAULT_TAB_OWNERSHIP_DIR` and browser UUID + targetId remain
shared. Before reusing a Chrome instance, the operator must confirm old connections
have ended, their autostart is disabled and they used the canonical ownership
registry. Unknown or different prior registry paths prohibit that transition;
absence of a registration does not prove a process stopped. Do not delete old
ownership records or seize unavailable sessions. No automatic route changes or
retained rollback are supported; current-format recovery preserves data and a
regression requires a newly verified corrected release.

### Scope

In general, it is the expectation that the AI agent or client using this MCP server validates any input (including tool calls and parameters) before sending it. The server provides powerful capabilities for browser automation and inspection, and it is the responsibility of the calling agent to ensure these are used safely and as intended.

Several tools in this project have the ability to perform actions such as writing files to disk (e.g., via browser downloads or screenshots), loading source maps, or dynamically loading Chrome extensions. These are intentional, documented features and are not vulnerabilities.

The server returns web content to the client as text (Markdown-like) or
structured data (`--experimentalStructuredContent`). The web content is returned
as-is to facilitate debugging and we do not consider changes in the output
text/Markdown structure based on the web content to be vulnerabilities. If
structure is important for your use case, use structured output
(`--experimentalStructuredContent`). Prefer using this server with trusted web
content or make sure your client takes precautions against prompt injections.

We appreciate feedback and suggestions from developers on how this tool can make it easier for them to build a more secure user experience, but will treat these exclusively as feature requests, and not vulnerabilities in chrome-devtools-mcp itself.

### Trusted host environment

`chrome-devtools-mcp` is a local developer tool. It runs with the privileges of
the user who starts it and trusts the environment it is started in, in the same
way that `npm`, `npx`, `node`, or `git` do when run in that environment. In
particular, we treat the following as trusted inputs:

- The current working directory the server is started in and its contents.
- Environment variables, including `PATH`, `npm_config_*`, and proxy settings.
- The package manager configuration and executable used explicitly by development
  or packaging commands. Server startup does not invoke npm, query the upstream
  registry, read or write the upstream version cache, or spawn an update checker.
- The Node.js installation and the Chrome binary the server launches or
  connects to.

Reports that require an attacker to control any of these are not considered
vulnerabilities in `chrome-devtools-mcp`. This includes placing executables or
configuration files (for example `npm.cmd` or `.npmrc`) in a workspace
directory that the server is later started from. Do not start the server, or
any other developer tooling, in a workspace you do not trust. MCP clients
typically use the opened workspace as the working directory for stdio servers;
if you need to inspect untrusted repositories, run the server in an OS-level
sandbox or a dedicated VM. Updates come only from the verified Actions artifact;
there is no startup update check to disable.

### MCP roots

`chrome-devtools-mcp` supports [MCP roots](https://modelcontextprotocol.io/specification/2025-06-18/client/roots). If the client specifies them, the MCP server will check the roots when accessing files.
Note that the MCP server always retains access to the OS-provided tmp directory. We treat security issues in the MCP roots implementation as low-severity issues because it is an optional configuration. To have full
filesystem sandboxing, we recommend using OS sandbox mechanisms.

There is no separate command client or unrestricted-path bypass. Explicit
`--filesystemRoot` directories and negotiated MCP roots still apply. The removed
`--workspace` and `--allowUnrestrictedPaths` options are rejected, including false
values. Managed profiles also reject explicit `--config` and `--tabOwnershipDir`;
the internal server still supports an explicit config file. Installer, actor,
probe and launcher share literal argument parsing. Root sources cannot be mixed;
multiple roots from the same source are preserved, and the launcher adds its
temporary default only when no explicit root exists. Managed startup disables
config discovery and isolates ambient CDM arguments and opt-in third-party tools.
Explicit JavaScript, URL, focus, CrUX and statistics restrictions and timeout 0
remain effective. Duplicate scalar browserUrl, idleTimeout and screencastFps
options are rejected within or across argument sources instead of pretending the
server honors last-wins. Boolean last-wins and repeatable URL/root lists remain.
These checks do not constitute OS filesystem confinement.

### Network guardrails

Optional `--allowed-url-pattern` and `--blocked-url-pattern` arguments configure the **browser** to reject access to the identified URLs. Note that this is not a complete network sandbox and it only applies to Chrome DevTools targets while `chrome-devtools-mcp` is attached to them.
To have a full network sandbox, we recommend using a separate OS/VM sandbox mechanism.

### JavaScript evaluation

The optional `--no-javascript-evaluation` argument disables specific server entry points for evaluating caller-provided JavaScript: the `evaluate_script` tool, the `initScript` parameter of `navigate_page`, and navigations to `javascript:`, `data:`, or `vbscript:` URLs. It is not a JavaScript sandbox and does not create a browser-wide execution boundary. Scripts owned by the page, and JavaScript triggered through otherwise permitted browser interactions (for example, clicking or typing), still run.

The `--experimentalDevtools` argument enables automation of DevTools targets, including the DevTools Console, which can evaluate caller-entered JavaScript in the inspected page. `--no-javascript-evaluation` does not restrict this UI path. If both options are configured together, input tools can still cause JavaScript to be evaluated in the inspected page through DevTools. Omitting `--experimentalDevtools` removes this particular path, but does not provide complete JavaScript confinement.

As with other tools, the client is responsible for validating tool calls and parameters before sending them.
