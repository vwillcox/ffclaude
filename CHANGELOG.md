# Changelog

## Unreleased

* macOS: the end-to-end tests now run there, and pass (45/45) in Zen 1.24.3b on macOS 27 over both link types.
  The browser ignores `$HOME` on macOS, so the test registers a uniquely named native host and removes it afterwards.
* Tests and the screenshot tool now also stop the copy of Zen/Firefox that macOS relaunches at startup (it used to
  be left running).
* `install.py --package-only` builds `dist/ffclaude.xpi` without installing anything.
* `install.py --diagnose` prints what a bug report needs (versions, OS, browsers, native-host registration,
  Claude Code and MCP status, whether a browser is connected) without changing anything, and shows the home
  folder as `~`.
* Browsers: the end-to-end suite now also passes on Linux in Firefox 161 (loaded as a temporary add-on), Firefox
  Developer Edition 162, Nightly 164, ESR 153.8, LibreWolf 161.0.1, Floorp 12.21.4 and Waterfox 153.9.
  Regular Firefox still won't install the unsigned add-on permanently.
* Tests: `tests/e2e.py --temporary-addon` loads the add-on through Marionette for regular Firefox, and
  `--with-claude` now finds `claude` the way the sidebar does (it no longer has to be on `PATH`).
  CI runs the end-to-end suite in Firefox, ESR and Developer Edition as well as Zen.
* GitHub: detailed bug report and compatibility report forms, and Discussions (Q&A, Ideas, Show and tell).
* **Installer fix (Linux):** the native host is now always registered in `~/.mozilla/native-messaging-hosts`.
  On systems where the browser keeps its profile under `~/.config` (fresh installs of current Firefox, Zen and
  Floorp), the installer used to write only to `~/.config/mozilla`, which no browser reads, so the add-on couldn't
  reach the bridge. Also registers for Waterfox (`~/.waterfox`), and never creates `~/.zen` or `~/.floorp`: Zen
  and Floorp switch to a new, empty profile when those folders appear. All of this was checked by running each
  browser.
* macOS: installed and used by hand in Zen 1.24.3b; the sidebar chat works.
* Releases: pushing a version tag runs every test, has addons.mozilla.org sign the add-on (unlisted, free) and
  publishes a GitHub release with the signed `.xpi`, which installs in regular Firefox too. The add-on now has an
  `update_url`, so copies installed from a release update themselves. `tools/release.py bump X.Y.Z` keeps the
  version numbers in step. See `docs/RELEASING.md`.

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
