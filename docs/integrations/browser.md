# Browser Automation

Triggerfish provides deep browser control through a dedicated managed Chromium
instance using CDP (Chrome DevTools Protocol). The agent can navigate the web,
interact with pages, fill forms, capture screenshots, and automate web workflows
-- all under policy enforcement.

## Architecture

Browser automation is built on `puppeteer-core`, connecting to a managed
Chromium instance via CDP. Every browser action passes through the
policy layer before reaching the browser.

The Linux, macOS, and Windows gateway downloads include Chromium. Setup
installs the bundled browser as a system package on Ubuntu 24.04 ARM64 and on
Ubuntu 24.04 x64 when AppArmor restricts unprivileged user namespaces. The
package installs Chromium under `/usr/lib/triggerfish/chromium` and grants that
executable the user-namespace access its sandbox needs. If setup is missing and
no compatible system Chrome is available, run `triggerfish dive --install-daemon`.

Other packaged builds can extract Chromium into the runtime directory on first
use. The gateway can also use Chrome at its standard installation path on
Linux hosts with AppArmor restrictions. When running from source, Triggerfish
looks for a locally installed Chromium-based browser.

::: info The `browser_navigate` tool requires `http://` or `https://` URLs.
Browser-internal schemes (like `chrome://`, `brave://`, `about:`) are not
supported and will return an error with guidance to use a web URL instead. :::

<img src="/diagrams/browser-automation-flow.svg" alt="Browser automation flow: Agent → Browser Tool → Policy Layer → CDP → Managed Chromium" style="max-width: 100%;" />

The browser profile is isolated per agent. The managed Chromium instance does
not share cookies, sessions, or local storage with your personal browser.
Credential autofill is disabled by default.

## Available Actions

All names in this table use the `browser_` prefix. Page commands with a `url` argument require the exact HTTP(S) URL of the selected document. History navigation uses the URL of the destination entry. Selectors identify elements in the main document.

| Tools | Operation |
| --- | --- |
| `navigate`, `reload`, `go_back`, `go_forward` | Open a URL, reload, or move to a verified history entry. |
| `snapshot`, `find`, `describe` | Read visible text and links, find literal text or an RE2 expression (including `/pattern/i`), or request a visual description of a fresh screenshot. |
| `click`, `dblclick`, `hover`, `drag`, `drop` | Interact with elements, drag between elements on the same page, or drop plain text. |
| `upload`, `drop` | Send authorized workspace files to an explicit file input or drop target on Linux. Supply one to eight workspace-relative paths, up to 2 MiB total. Both the source read and the exact bytes going to the destination must pass the configured policy. |
| `eval`, `run_code` | Read a fixed page projection such as `document.title` or `async page => await page.viewportSize()`. The expression selects a native read. Supported element projections include visible leaf text, ID, class, test ID and ARIA label. |
| `type`, `fill`, `select`, `check`, `uncheck` | Enter text, replace a field value, optionally submit a filled field with Enter, select an option, or set checkbox state. |
| `press`, `keydown`, `keyup` | Send printable characters, Shift, and page editing or navigation keys to the focused element. |
| `mousedown`, `mousemove`, `mouseup`, `mousewheel`, `scroll` | Drive the pointer and scroll within the viewport. |
| `resize`, `highlight`, `generate_locator`, `wait` | Resize the viewport, add a bounded outline style or remove one or all tool-created highlights, produce a CSS locator, or wait for an element. |
| `dialog_accept`, `dialog_dismiss` | Answer a pending main-document dialog. Supply a selector to click and answer its dialog within the same invocation. |
| `session_list` | List this agent’s running managed browser by opaque session ID. An idle agent receives an empty list. Enumeration does not start a browser. |
| `tab_new`, `tab_list`, `tab_select`, `tab_close`, `close` | Manage the session’s own tabs or close its managed browser. Close a tab by its session-local ID, including after its domain grant expires. |
| `localstorage_get`, `localstorage_list`, `sessionstorage_get`, `sessionstorage_list` | Read recognized UI preferences in the selected top-level document. |
| `localstorage_set`, `sessionstorage_set` | Replace the selected preference at its exact key. Set `theme` to `light`, `dark` or `system`, or `language` to `de`, `en`, `es`, `fr`, `it`, `ja`, `ko`, `pt` or `zh`. |
| `localstorage_delete`, `sessionstorage_delete` | Remove one exact storage key and return a status. |
| `localstorage_clear`, `sessionstorage_clear` | Remove **every key** from the selected storage area. Local storage is shared by same-origin tabs in the managed profile. Session storage belongs to the selected tab and origin. |
| `cookie_get`, `cookie_list`, `cookie_set`, `cookie_delete`, `cookie_clear` | Read recognized secure theme and language preferences for the selected HTTPS host. Writes and clears apply to Triggerfish-managed preference cookies. |
| `state_save`, `state_load` | Save or restore finite preferences for the exact origin across local storage, session storage and managed cookies. Call `state_save` after a load to see the resulting values and per-store outcomes. |
| `console` | Read up to 32 main-document console messages of 512 characters each. Set `level` to `debug`, `info` (default), `warning`, or `error`. Frame changes and navigation clear the in-memory history. |
| `requests`, `request` | List same-origin main-document requests by opaque ID, or inspect one request’s HTTP method, resource type, status and elapsed time. |
| `tracing_start`, `tracing_stop` | Capture a bounded Chrome Trace Event JSON timeline of browser actions and requests in the selected document. |
| `route`, `route_list`, `unroute` | Simulate failed same-origin image, font and media requests using path globs. Omit the status to abort, or supply a 4xx/5xx status for an empty response. |
| `attach`, `detach`, `resume` | Attach to this agent’s managed browser by session ID, detach while Chromium keeps running, or resume a debugger-paused managed tab. |
| `kill_all`, `delete_data` | Terminate this agent’s managed Chromium process. Once closed, erase its native Linux browser profile. An interrupted erase can be retried. The classification watermark survives. |
| `screenshot`, `pdf` | Return PNG or PDF bytes as base64 JSON, up to 4 MiB per capture. For a PNG, pass an ID, class, or tag `selector` to crop to the visible part of an element, or `hires: true` for double resolution. Both formats accept a suggested download basename. Long responses use the normal `read_more` cache. |
| `video_start`, `video_stop` | Start recording the selected viewport. Stop returns a 640 × 360 VP8 WebM as base64, along with its duration, byte length, and whether a size limit ended capture early. An optional `filename` is a suggested download basename such as `layout.webm`. |
| `video_chapter`, `video_show_actions`, `video_hide_actions` | Add a visible card with a `title` and optional `description`, or show and hide action names and highlights on controls. The optional `duration` is 250–5000 milliseconds. Badges support the four corner positions. |
| `show_annotate` | Request feedback from the owner in the initiating chat. Tidepool supports drawing boxes or entering coordinates. The CLI shows a text preview and accepts `x,y,width,height &#124; note`. The result contains a numbered PNG, original pixel crops of up to four regions and their notes. |

After an unsuccessful browser launch, `delete_data` requires a verified process exit. Reopen and close the managed browser before retrying. A Flatpak singleton lock may require a graceful close.

Video and design review use a single selected document whose frames and observed
resources have the same origin. A tab or document switch ends capture. A fresh managed tab is required to observe the complete document. Tabs
that used a worker or popup with untraceable resource origins are ineligible. Browser
recordings sample up to four frames per second for 30 seconds and stay available
for retrieval for 60 seconds from start. A recording retains up to 8 MiB of
input frames and returns up to 4 MiB of video. Retrieve longer responses through
`read_more` while the source and owner remain authorized.

`browser_describe` checks the screenshot against the selected model destination
before sending it. For `INTERNAL`, `CONFIDENTIAL`, and `RESTRICTED` sessions,
configure an explicit route for that level through `models.classification_models`
or an approved model profile. The default vision model can receive `PUBLIC` screenshots.

## Domain Policy Enforcement

Every URL the agent navigates to is checked against a domain allowlist and
denylist before the browser acts.

### Configuration

```yaml
web:
  domains:
    allowlist:
      - "*.example.com"
      - "github.com"
    denylist:
      - "*.malware-site.com"
    classifications:
      - pattern: "*.internal.company.com"
        classification: INTERNAL
```

### How Domain Policy Works

1. Agent calls `browser_navigate({url: "https://github.com/org/repo"})`
2. `PRE_TOOL_CALL` hook fires with the URL as context
3. Policy engine checks the domain against allow/deny lists
4. If denied or not on the allowlist, the navigation is **blocked**
5. If allowed, the domain classification is looked up
6. Session taint escalates to match the domain classification
7. Navigation proceeds

A populated allowlist admits matching domains. An empty allowlist admits public network destinations subject to the denylist, classification, active skill, and SSRF checks. Browser connections pass through the policy proxy.

## Screenshots and Classification

Screenshots captured with `browser_screenshot` inherit the session's current taint
level. If the session is tainted at `CONFIDENTIAL`, all screenshots from that
session are classified as `CONFIDENTIAL`.

This matters for output policy. A screenshot classified at `CONFIDENTIAL` cannot
be sent to a `PUBLIC` channel. The `PRE_OUTPUT` hook enforces this at the
boundary.

## Page content and lineage

`browser_snapshot` returns the main document’s visible text and links.
`browser_find` searches main-document text. A screenshot, PDF or visual
description includes the rendered frames, so every contributing frame and
recorded network resource must remain authorized through delivery. The same
domain and session classification checks apply when reading a cached capture.

Chromium verifies the effective origins of blank and inline frames. Targeted
native gestures check the foreground hit against the main document. Keyboard,
coordinate and drag commands require a same-origin frame tree. A successful
gesture that navigates can return `Done.` without including destination content.
An opaque sandboxed frame can prevent visual capture or native input even when
its URL is allowed. Main-document text and link reads remain available.

Use a dialog tool with a selector for a click that is expected to open a
confirmation or prompt. An ordinary tool call dismisses dialogs that appear
while it holds the browser. A timed-out dialog trigger requires a reload before
arming another selector on that document.
If an idle child frame or background tab opens a dialog that the selected
document cannot answer, use `browser_tab_close` with the managed tab ID.

When a lineage store is configured, the harness records the browser tool name,
access time, user, session and session classification with the tool result.

## Security Controls

### Per-Agent Browser Isolation

Each agent gets its own browser profile. This means:

- No shared cookies between agents
- No shared local storage or session storage
- No access to host browser cookies or sessions
- Credential autofill disabled by default
- Browser extensions are not loaded

### Policy Hook Integration

All browser actions pass through the standard policy hooks:

| Hook                 | When It Fires                          | What It Checks                                          |
| -------------------- | -------------------------------------- | ------------------------------------------------------- |
| `PRE_TOOL_CALL`      | Before every browser action            | Domain allowlist, URL policy, action permissions        |
| `POST_TOOL_RESPONSE` | After browser returns data             | Apply response policy and session classification |
| `PRE_OUTPUT`         | When browser content leaves the system | Classification check against destination                |

### Resource Limits

- Navigation timeout prevents the browser from hanging indefinitely
- PNG and PDF capture results have a 4 MiB limit

## Enterprise Controls

Enterprise deployments have additional browser automation controls:

| Control                       | Description                                                              |
| ----------------------------- | ------------------------------------------------------------------------ |
| Domain-level classification   | Intranet domains automatically classified as `INTERNAL`                  |
| Blocked domains list          | Admin-managed list of prohibited domains                                 |
| Screenshot retention policy   | How long captured screenshots are stored                                 |
| Browser session audit logging | Full logging of all browser actions for compliance                       |
| Disable browser automation    | Admin can disable the browser tool entirely for specific agents or roles |

## Example: Web Research Workflow

A typical agent workflow using browser automation:

```
1. User:  "Research competitor pricing on example-competitor.com"

2. Agent: browser_navigate({url: "https://example-competitor.com/pricing"})
          -> PRE_TOOL_CALL: domain "example-competitor.com" checked against allowlist
          -> Allowed, classified as PUBLIC
          -> Navigation proceeds

3. Agent: browser_snapshot({})
          -> Main-document text and links returned at session taint level (PUBLIC)

4. Agent: browser_find({url: "https://example-competitor.com/pricing", text: "price"})
          -> Text extracted, classified as PUBLIC
          -> Configured lineage store records browser_find and session classification

5. Agent: Summarizes pricing information and returns to user
          -> PRE_OUTPUT: PUBLIC data to user channel -- ALLOWED
```
