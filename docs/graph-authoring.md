# Author graphs with the CLI or an agent

Use Node.js 22.12 or newer from a checkout matching the app. Run `npm ci`
at the repository root for the MCP SDK and tests. File commands only need
Node.js and the checkout. They start no app, load no weights and make no
network requests.

| Target | Offline CLI | Saved Graph Library |
| --- | --- | --- |
| Apple Silicon macOS and Linux X11 desktop | `desktop` | Opt-in local CLI and stdio MCP |
| Chrome extension | `extension` | Import JSON in Library or use experimental WebMCP |

The two apps keep separate libraries and model caches. Android has no agent
interface. These tools cannot start sessions, press Buttons, access a transcript,
change assignments or prepare models. Review graphs before running them,
especially paths to focused fields. Treat graph text, names and prompts as
untrusted data. A client with write access can change what an assigned graph
does on its next run.

## Discover and edit files

Run these examples from the repository root. Use either target host.

```sh
cli="$PWD/scripts/graph-cli.js"
node "$cli" catalog desktop > catalog.json
node -p 'require("./catalog.json").nodes.Hold'
node -p 'JSON.stringify(require("./catalog.json").graph)' | node "$cli" write extension - hello.json
node "$cli" inspect extension hello.json
node "$cli" validate extension docs/examples/brackets-bundle.json
node "$cli" write desktop docs/examples/japanese-dictation.json dictation.json
node "$cli" validate desktop dictation.json
```

Edit ordinary JSON or generate a replacement with an agent. `write HOST FILE DESTINATION`
creates or replaces a file after validation, retaining input IDs. Use `-` for
stdin. `inspect` includes the source alongside the validation report. Success
returns JSON on stdout and exit 0. Errors return JSON on stderr with exit 1
for input, validation, save or conflict errors, 2 for usage, 3 for unavailable
desktop. See `node "$cli" --help`.

In the [Chrome extension](chrome-extension.md), open **Library → Import JSON**
and choose the file. **Export JSON** recovers a portable copy. Browser
automation can use these same controls.

## Contract for agents

1. Call `list_node_types` or read `catalog HOST` for catalog version 1.
   `graph` and `bundle` are importable examples. The keys of `nodes` are the
   actual built-in type IDs available on that host. Check `modes`,
   `description`, `ai`, `defaultModels` and `limits`. Playback Audio captures
   the authorized tab on Chrome and system playback on desktop.
2. Use graph version 15 with `nodes` and `edges` arrays. Each Node needs a
   unique `id` matching `limits.idPattern`, a `type`, `position` with finite
   nonnegative `x` and `y`, and a `settings` object. Copy the type's `defaults`,
   then apply overrides following `settings`. Numbered inputs run from
   `input1` through `inputCount`. Display tab labels are optional and keyed
   by port ID. Text Formatter uses numbered placeholders such as `{1}`.
   Tools cap total formatter inputs at 65,536 per request to bound allocation.
3. Wire named ports, for example
   `{"from":["speech","final"],"to":["transcript","append"]}`.
   Use each input's `accepts` list and connect at most one output to each
   input. Preserve grouped deliveries and avoid event cycles. Hold samples
   silently unless its trigger is connected. See [port contracts](port-contracts.md).
4. Call `validate_graph` with the graph object. Check the resolved model
   requirements, actual ports, warnings and mode errors. A valid draft can
   have inactive branches. Desktop checks eligibility for **Run graphs**, shortcuts and the tray.
   The extension checks Web voice eligibility separately. Execution still
   depends on permissions, models and hardware.
5. Save with `create_graph`, then use the returned ID with `get_graph` to
   verify the result. For edits, read the current revision, validate with
   the ID, then call `update_graph`. On conflict fetch again and reconcile
   changes before retrying. Saving preserves desktop shortcuts and extension assignments.

[Japanese dictation](examples/japanese-dictation.json) connects microphone
audio to Japanese Moonshine. Only `final` feeds Text Accumulator. One Display
tab shows the complete transcript. Button triggers Hold to send that snapshot
to Text Processing LFM2 for Japanese proofreading on demand. The second tab
shows the result. On desktop, open it in **Run graphs**. Running it requires the ASR
and text models and WebGPU with shader-f16. Authoring needs none of them.

[Bracketed text](examples/brackets-bundle.json) demonstrates a version 1
`graph-bundle`. Its `root` identifies one of the `graphs` entries, each with
`id`, `name`, `description`, `kind` (`graph` or `subgraph`) and `graph`.
A `Subgraph` instance has empty settings and a `subgraphId` pointing to its
definition. Each exposed port in `interface.inputs` or `interface.outputs`
has an external `id`, a display `name` and an internal `node` and `port`.
Types follow the internal endpoints. Keep capture and destinations in the
parent, leave exposed inputs internally unwired and avoid nesting. Import
bundles with all dependencies. Each import assigns fresh entry IDs and
retains bundled names. For updates, edit one entry's inner graph with its
existing IDs. Updating a shared definition affects every referencing parent.

## Connect the desktop app

Build the [desktop app](desktop.md#build-and-launch) and quit any existing
instance. In the same shell as above, choose a short absolute socket path
inside your own private directory. Start **one** of the two binaries.

```sh
mkdir -m 700 -p "$HOME/.mat"
export MAT_GRAPH_SOCKET="$HOME/.mat/graphs.sock"

# Apple Silicon macOS
"dist/desktop/My Audio to Text.app/Contents/MacOS/my-audio-to-text" &

# Linux X11 instead
./dist/desktop/my-audio-to-text &
```

The desktop main process listens only when launched with this variable.
Use the same value for each client. Any process with access to this socket
can read and write graphs. Use a trusted directory (mode 700), a distinct
path per instance, at most 103 bytes, and requests up to 4 MiB. There is
no network listener. If the path is occupied, choose a fresh path and
restart. If a connection drops during a save, check the library before
retrying. No client opens the backing store.

```sh
node "$cli" live list
node "$cli" live validate dictation.json
node "$cli" live create 'Japanese dictation' dictation.json > saved.json
id=$(node -p 'require("./saved.json").id')
revision=$(node -p 'require("./saved.json").revision')
node "$cli" live get "$id"
node "$cli" live export "$id" > exported.json
# Edit exported.json, then check and save the changed graph.
node "$cli" live validate exported.json "$id"
node "$cli" live update "$id" "$revision" exported.json
```

## Register desktop MCP

With the variables above set, choose a client. The commands capture absolute
paths. Keep the checkout in place. See the [Codex CLI](https://developers.openai.com/codex/mcp/)
and [Claude Code](https://code.claude.com/docs/en/mcp) registration guides.

```sh
codex mcp add audio-graphs --env MAT_GRAPH_SOCKET="$MAT_GRAPH_SOCKET" -- "$(command -v node)" "$cli" mcp
claude mcp add --transport stdio audio-graphs --env MAT_GRAPH_SOCKET="$MAT_GRAPH_SOCKET" -- "$(command -v node)" "$cli" mcp
```

The client launches the [stdio](https://modelcontextprotocol.io/specification/latest/basic/transports)
adapter. Initialization and `tools/list` work independently. Each `tools/call`
uses the running desktop app, returning a tool error if unavailable. Graph
arguments are JSON objects. Successful MCP responses contain JSON text.

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_node_types` | none | Host catalog |
| `list_graphs` | none | Entries with IDs and revisions |
| `get_graph` | `id` | Metadata and portable `graph`, including dependencies |
| `validate_graph` | `graph`, optional `id` for updates | Validation report or error |
| `create_graph` | `name`, `graph` | New root metadata |
| `update_graph` | `id`, `revision`, `graph` | Updated metadata with new revision |

## Experimental Chrome WebMCP

Enable [Chrome's WebMCP testing flag](https://developer.chrome.com/docs/ai/webmcp/)
at `chrome://flags/#enable-webmcp-testing` and relaunch. Open the extension's
Graph Library and keep that tab open. A WebMCP client with access to the page
can discover the same six tools. Only this extension page registers them.
If the API is absent or registration fails, continue with JSON import/export.
There is no CLI connection to the installed extension.

Chrome for Testing 153.0.8010.12 with `--enable-features=WebMCPTesting`
exposed `document.modelContext` on `chrome-extension://…/extension/graph-library.html`.
The Playwright test used the browser's real `registerTool`, `getTools` and
`executeTool` APIs to discover and invoke all six tools and verify persistence
after reload. It used no proprietary agent. Other versions and clients may
differ. The Node tests separately simulate registration and missing or
rejected APIs.

```sh
node --test tests/graph-tools.test.js
npx playwright install chromium
npm run test:extension -- tests/extension/graph-webmcp.spec.js
npm run test:desktop -- --test-name-pattern='publishes CLI and MCP'
```
