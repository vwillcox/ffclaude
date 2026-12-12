# Changelog

## Unreleased

### Fixes

* Claude Code can now see which of its tabs you've stopped: `tabs_context` marks them **stopped by the user**, so
  Claude knows to leave them alone instead of finding out from a refused action.

### Development

* **Windows is tested in a real browser now.** The end-to-end suite (`tests/e2e.py`) runs on Windows, and CI runs it
  there on every push and release in headless Zen, Firefox and Firefox Developer Edition. It goes through the same
  registry entry, `.bat` launcher and localhost-TCP link that `install.py` sets up. The sidebar chat hasn't been
  tried on Windows yet.
* Release workflow: Mozilla's `web-ext` (linting and signing) updated from 8.10.0 to 10.9.0. The linter's verdict is
  unchanged: no errors, warnings or notices.
* Dependabot proposes updates to the pinned GitHub Actions, at most once a month and only for releases at least a
  week old.

## 0.0.4 (2026-12-12)

### Highlights

* **The add-on and the bridge check each other's version.** The add-on updates itself, but the bridge is your git
  checkout, so the two can drift apart. When they do, the sidebar shows **ffclaude versions differ** with what to run,
  and Claude Code passes the same advice on; after updating, press **Reconnect** in the sidebar instead of
  restarting the browser. A Claude Code session started from a newer or older checkout than the bridge running in
  the browser is told too. If a future version can't work with the other side at all, ffclaude says which side to
  update instead of failing in confusing ways.
* **Stop controls a web page can't hide.** Right-click a tab (or the toolbar button) → **Stop Claude in this tab**,
  or set a shortcut for **Stop Claude in the current tab** in Manage Extension Shortcuts. Stop now also lasts through
  an add-on update or a browser restart, keeps Claude from closing the tab, and the on-page pill shows while Claude reads a page too, not
  only while it clicks or types. The menu item for taking a tab back is now **Take this tab back from Claude Code**
  (it was "Stop letting Claude Code control this tab", too easy to mistake for Stop).
* **Privacy, spelled out.** A new README section, [What Claude sees, and where it goes](README.md#what-claude-sees-and-where-it-goes),
  lists what reaches Anthropic through your Claude Code session (including the title and URL of the tab you're
  looking at, with each sidebar message) and what stays on your computer (sidebar transcripts in
  `~/.claude/projects/`). The add-on now also declares **browsing activity** in Firefox's data-sharing list, next to
  website content, so **Firefox asks you to approve the update** to this version.

### Performance

* **Nothing runs on your pages unless Claude has tabs.** ffclaude no longer injects a script into every page, and
  it only listens to network requests and page loads in the tabs Claude is using (until now it saw every request
  in the browser).
* `read_page` with a small `depth` no longer walks the whole page; on large pages it is much faster.
* The sidebar's background Claude Code process ends after **10 minutes** idle instead of 30 (the next message picks
  the conversation up again), and the bridge checks on it about once a second instead of twenty times.

### Fixes

* `read_page` says when it stopped because the page has too many elements, instead of blaming the character limit.
* A sidebar chat can no longer close tabs in another window.
* After the add-on restarted (an update does that), a page could keep showing Claude's pill with a button that no
  longer did anything. ffclaude now removes it, and redraws a working one in tabs that are still stopped. The pill
  also comes back when a stopped tab's page reloads.
* **Claude Code lost its tabs when the browser restarted.** The "Claude Code" group came back with your session, but
  ffclaude had forgotten it as the browser closed, so the tabs in it were no longer Claude's. They are again now.
* Claude's first action in a tab the browser had unloaded (Zen unloads idle tabs, and a restored session starts with
  them unloaded) could fail with "Missing host permission for the tab".

### Development

* GitHub Actions: every action updated to its Node 24 release (no more Node 20 deprecation warnings).
* Release runs skip the macOS test jobs, which could wait hours for one of GitHub's macOS runners. Every push still
  runs them. (0.0.3 was released with this change too.)
* End-to-end tests: `--addon-version` packages the add-on as another version, to test the version advice. The tests
  now also use the tab's right-click menu as a user would (Stop, Let Claude continue), restart the add-on with a tab
  stopped, and restart the browser itself.

## 0.0.3 (2026-12-08)

### Security

Hardening from a security review of 0.0.2. Please update; details will follow once the fixed release is out.

* **`javascript_tool` only ever runs code with the page's own privileges.** On pages whose Content Security Policy
  forbids that, it now returns an error and suggests `read_page`, `find`, `get_page_text`, `form_input` and
  `computer` actions instead.
* **Site permission is checked again where the action happens.** If a tab moves to another site during a call
  (a redirect, back or forward), the rest of the call is refused; the next call asks about the new site.
* **"Allow once" is now "Allow for this chat"**: a sidebar chat's permission no longer carries over to other chats or
  to terminal sessions, and is forgotten when the chat is closed. The buttons of a permission request can't be
  pressed for a moment after it appears, and it no longer takes the keyboard focus from a text field.
* **Sidebar chats only see and use tabs in their own window.** Closing a chat gives back the tabs it was shared.
* **Page titles and URLs are quoted** when they are passed to Claude (`tabs_context`, the sidebar's
  `<browser_context>`), so a page can't make them look like instructions or other tabs.
* **ffclaude no longer runs in private windows.**
* **Windows (TCP):** the bridge and its clients now both prove they know the shared secret, without sending it.
  **After updating, restart the browser** so the bridge and Claude Code's MCP server use the same version.
* **`file_upload`:** if Claude Code was started in your home folder (or above it), that folder no longer counts as
  an allowed upload folder. Hard links and Windows network paths are refused, and the file is checked as it is
  opened, not before.
* **Release workflow:** signing and publishing run in separate jobs, so no single job holds both the signing keys
  and the right to publish; actions are pinned by commit and web-ext by exact version; unsigned files are never
  published.

### Fixes

* Sidebar (Windows): the `claude` command is now resolved with the same `PATH` it is run with.
* `read_network_requests` no longer shows requests from the site a tab was on before it was shared with Claude.
* **Stop** is checked between the key presses of a single `key` action.

### Documentation

* The signed 0.0.2 add-on is out ([release](https://github.com/vwillcox/ffclaude/releases/tag/v0.0.2)). The README
  and `install.py` now point to the signed `.xpi` on the latest GitHub release as the way to install, in regular
  Firefox too. Installing your own unsigned build is described separately.
* The bug report form asks whether you run the signed release or your own build.
* `docs/RELEASING.md`: check that a file downloaded from the Developer Hub is really signed before publishing it.

## 0.0.2 (2026-12-07)

### Highlights

* **Signed by Mozilla.** Release downloads (`ffclaude-<version>.xpi` on the GitHub release) are signed through
  addons.mozilla.org, so they install in **regular Firefox** as well as Zen and the other Firefox-based browsers,
  with no `about:config` change. Copies installed from a release update themselves.
* **Many more browsers tested.** The end-to-end suite (every tool, in a real browser) passes on Linux in Firefox 161,
  Firefox Developer Edition 162, Nightly 164, ESR 153.8, LibreWolf 161.0.1, Floorp 12.21.4 and Waterfox 153.9,
  as well as Zen. CI now runs it in Zen, Firefox, Firefox ESR and Firefox Developer Edition.
* **macOS:** installed and used by hand in Zen 1.24.3b on macOS 27 (the sidebar chat works), and the end-to-end
  suite passes there.
* **`install.py --diagnose`** prints what a bug report needs (versions, OS, browsers, native-host registration,
  Claude Code and MCP status, whether a browser is connected). It changes nothing and shows your home folder as `~`.

### Fixes

* **Installer (Linux):** the native host is now always registered in `~/.mozilla/native-messaging-hosts`. Where the
  browser keeps its profile under `~/.config` (fresh installs of current Firefox, Zen and Floorp), the installer
  used to write only to `~/.config/mozilla`, which no browser reads, so the add-on couldn't reach the bridge. It
  also registers for Waterfox now (`~/.waterfox`), and never creates `~/.zen` or `~/.floorp`, because Zen and
  Floorp switch to a new, empty profile when those folders appear. Each rule was checked by running the browsers.

### For contributors

* GitHub: detailed bug report and compatibility report forms, and Discussions (Q&A, Ideas, Show and tell).
* Releases are automated: pushing a version tag runs every test, has addons.mozilla.org sign the add-on (unlisted)
  and publishes the GitHub release. `tools/release.py bump X.Y.Z` keeps the version numbers in step. See
  `docs/RELEASING.md`.
* `install.py --package-only` builds `dist/ffclaude.xpi` without installing anything.
* `tests/e2e.py` runs on macOS (the browser there ignores `$HOME`, so it registers a uniquely named native host
  and removes it afterwards), loads the add-on through Marionette for regular Firefox (`--temporary-addon`), and
  with `--with-claude` finds `claude` the way the sidebar does. Tests and the screenshot tool also stop the copy
  of the browser that macOS relaunches at startup.

## 0.0.1 (2026-12-07)

First public preview.

* Firefox/Zen add-on with 14 browser tools for Claude: tabs, navigation, screenshots and zoom, clicking, typing,
  keys, scrolling, drag and drop, forms, page reading and search, JavaScript, console and network logs, and file upload.
* MCP server (`zen-browser`) so Claude Code in a terminal can drive the browser.
* A sidebar chat that runs a headless `claude -p` session on your Claude Code login, with browser tools only,
  per-site permission prompts and a model picker.
* Claude's tabs are kept in "Claude Code" / "Claude" tab groups, and an on-page indicator has a Stop button.
* A cross-platform installer (`install.py`) for Linux, macOS and Windows. On Windows the link between Claude Code
  and the browser uses localhost TCP with a token.
* Tested in Zen 1.25.1b on Linux. The add-on isn't signed yet: see the README's known issues.
