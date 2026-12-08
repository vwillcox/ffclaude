# Changelog

## Unreleased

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
