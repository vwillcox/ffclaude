# ffclaude: Claude in your Firefox-based browser

[![tests](https://github.com/vwillcox/ffclaude/actions/workflows/tests.yml/badge.svg)](https://github.com/vwillcox/ffclaude/actions/workflows/tests.yml)
![version](https://img.shields.io/badge/version-0.0.4-orange)
[![signed release](https://img.shields.io/github/v/release/vwillcox/ffclaude?label=signed%20release&color=brightgreen)](https://github.com/vwillcox/ffclaude/releases/latest)
![status](https://img.shields.io/badge/status-early%20preview-yellow)
[![license](https://img.shields.io/badge/license-MPL--2.0-blue)](LICENSE)

**ffclaude** lets Claude see and act on web pages in [Zen](https://zen-browser.app) and other Firefox-based
browsers. It works in two ways:

* **Claude Code in your terminal can drive the browser.** An MCP server (`zen-browser`) gives Claude Code
  14 browser tools: open and close tabs, navigate, take screenshots, click, type, fill in forms, read the page,
  run JavaScript, and read console and network logs.
* **A sidebar chat in the browser.** Ask Claude to do something on the page you're looking at.

**No API key is needed.** Everything runs through your own [Claude Code](https://claude.com/claude-code) CLI
and your Claude login, so it uses your Pro/Max plan rather than pay-per-token API billing.

**The add-on is signed by Mozilla.** Download it from the
[latest release](https://github.com/vwillcox/ffclaude/releases/latest) (see [Install](#install)).

![Claude Code filling in a form in Zen, with the orange "Claude Code" tab group and the on-page Stop button](docs/screenshots/claude-code.png)

> [!IMPORTANT]
> **ffclaude 0.0.4 is an early preview.** Read [Known issues](#known-issues-and-limitations) before you install it. In short:
> * The add-on is now **signed by Mozilla**. Get `ffclaude-<version>.xpi` from the
>   [latest release](https://github.com/vwillcox/ffclaude/releases/latest): it installs in **regular Firefox** as
>   well as Zen and the other Firefox-based browsers, with no `about:config` change, and updates itself.
> * Day-to-day use has been in **Zen on Linux**, and the sidebar has been used by hand in **Zen on macOS**. The automated end-to-end tests (every tool, in a real browser) also
>   pass in Zen on macOS, on Linux in Firefox, Firefox Developer Edition, Nightly, ESR, LibreWolf, Floorp and
>   Waterfox, and on Windows (in CI) in Zen, Firefox and Firefox Developer Edition. Nobody has used it by hand on
>   Windows yet.
>
> This is an independent project. Anthropic didn't make it and doesn't support it.

---

## Contents

* [Screenshots](#screenshots)
* [What works where](#what-works-where)
* [Install](#install)
* [Using it from Claude Code (terminal)](#using-it-from-claude-code-terminal)
* [Using the sidebar](#using-the-sidebar)
* [Claude's tabs and tab groups](#claudes-tabs-and-tab-groups)
* [Stopping Claude](#stopping-claude)
* [Security and privacy](#security-and-privacy)
* [Known issues and limitations](#known-issues-and-limitations)
* [Configuration](#configuration)
* [Troubleshooting](#troubleshooting)
* [Uninstall](#uninstall)
* [Getting help, ideas and bug reports](#getting-help-ideas-and-bug-reports)
* [Development](#development)
* [License](#license)

## Screenshots

| | |
|---|---|
| ![Sidebar chat after filling in a booking form](docs/screenshots/sidebar-chat.png) | ![Sidebar asking for permission to act on a site](docs/screenshots/sidebar-permission.png) |
| **Sidebar chat.** Claude fills in a form in the page you're on and stops before submitting it. | **Per-site permission.** The sidebar asks before Claude first acts on a site. |
| ![Claude Code acting on a page](docs/screenshots/claude-code.png) | ![The page after the user pressed Stop](docs/screenshots/stopped.png) |
| **Claude Code at work.** An orange glow and a "Claude: …" pill show what it's doing. | **Stopped.** One click on the pill stops Claude in that tab until you let it continue. |

All four come from Zen 1.25 on Linux and show a real session (the sidebar chat used Claude Haiku).
`tools/screenshots.py` regenerates them.

## What works where

| | Status |
|---|---|
| **Zen** (Linux) | ✅ Tested: Zen 1.25.1b (Firefox 161 base), Claude Code 2.1.337 |
| **Zen** (macOS) | ✅ Tested: installed by hand in Zen 1.24.3b on macOS 27 (Apple silicon); the sidebar chat works and the end-to-end suite passes |
| **Zen** (Windows) | ✅ End-to-end suite passes in CI: Zen 1.26b. Not used by hand yet (see Windows below) |
| **Firefox Developer Edition, Nightly, ESR** (Linux) | ✅ End-to-end suite passes: Developer Edition 162, Nightly 164, ESR 153.8 |
| **LibreWolf, Floorp, Waterfox** (Linux) | ✅ End-to-end suite passes: LibreWolf 161.0.1, Floorp 12.21.4, Waterfox 153.9 |
| **Firefox (regular release)** | ✅ End-to-end suite passes in Firefox 161 (Linux) and 162 (Windows). Install the [signed release](#3-install-the-add-on); it won't take an unsigned build of your own ([why](#builds-from-source-arent-signed)) |
| **Flatpak / Snap browsers** | ⚠️ The sandbox gets in the way. See [Flatpak and Snap browsers](#flatpak-and-snap-browsers) |
| **Linux** (any distribution) | ✅ Tested on Arch Linux; nothing is distribution-specific |
| **macOS** | ✅ Installed and used by hand (Zen); end-to-end suite passes; installer and unit tests pass in CI |
| **Windows 10/11** | 🟡 End-to-end suite passes in CI in Zen 1.26b, Firefox 162 and Developer Edition 163 (GitHub's Windows Server runners), through the registry entry, `.bat` launcher and localhost-TCP link the installer sets up; installer and unit tests pass too. The sidebar chat and installing by hand haven't been tried yet |
| **Chrome / Edge / Brave** | ❌ Not supported (use Anthropic's own Claude in Chrome) |

You also need **Python 3.9+** (standard library only, nothing to `pip install`), **Claude Code** installed
and logged in (`claude` works in a terminal), and a browser based on **Firefox 142 or newer**.

The [signed add-on from the latest release](#3-install-the-add-on) installs in all of them with no `about:config`
change. Only a build of your own needs [unsigned add-ons allowed](#installing-your-own-build-unsigned).
"End-to-end suite passes" means `tests/e2e.py` drove every tool in that browser; day-to-day use has mostly been in Zen.

If you try it somewhere marked 🟡, or in a browser that isn't listed, please
[send a compatibility report](https://github.com/vwillcox/ffclaude/issues/new?template=compatibility_report.yml),
even if everything works.

## Install

### 1. Get the code

```bash
git clone https://github.com/vwillcox/ffclaude.git
cd ffclaude
```

(Or download the ZIP from GitHub and unpack it.) Keep the folder where it is: the browser and Claude Code
run the bridge from it.

### 2. Run the installer

| Linux / macOS | Windows (PowerShell or cmd) |
|---|---|
| `python3 install.py` | `py install.py` |

The installer only touches your user account (no admin rights) and is safe to run again. It:

1. packages the extension as `dist/ffclaude.xpi` (an unsigned build of your checkout; most people install the
   signed release instead, see step 3);
2. registers the native-messaging host `ffclaude_bridge`, which lets the browser start the bridge:
   * **Linux:** `~/.mozilla/native-messaging-hosts/`, which Firefox, Zen, Floorp, LibreWolf and Waterfox all read
     (also new installs that keep their profile under `~/.config`), plus `~/.librewolf/…` and `~/.waterfox/…` if
     they exist, since those browsers check their own folder first. Installed a new browser later? Run it again.
   * **macOS:** `~/Library/Application Support/Mozilla/NativeMessagingHosts/`
   * **Windows:** the registry key `HKCU\Software\Mozilla\NativeMessagingHosts\ffclaude_bridge`
3. saves the location of your `claude` CLI (and your `PATH`) in ffclaude's config file;
4. runs `claude mcp add --scope user zen-browser -- <python> <path>/native-host/ffclaude_bridge.py mcp`.

### 3. Install the add-on

Download **`ffclaude-<version>.xpi`** from the [latest release](https://github.com/vwillcox/ffclaude/releases/latest)
and open it in your browser: click it in the browser's downloads list, drag it onto a browser window, or go to
`about:addons` → ⚙ (gear icon) → **Install Add-on From File…**. Then click **Add**.

The release add-on is **signed by Mozilla**. It installs in regular Firefox, Zen, Firefox Developer Edition,
Nightly, ESR, LibreWolf, Floorp and Waterfox without any `about:config` change (each of these, on Linux, loaded the
signed 0.0.2 with signature checks on), and it **updates itself** when a new release comes out. After an update,
`git pull` and run the installer again so the bridge matches the add-on. Until you do, the sidebar shows **ffclaude
versions differ** with what to run, and Claude Code passes the same advice on; afterwards press **Reconnect** in the
sidebar (or restart the browser).

Firefox will warn that the add-on can **access your data for all websites** and **exchange messages with programs
other than Firefox**. ffclaude needs both: the first to read and act on pages, the second to talk to Claude Code.
Firefox also lists the data it shares: **website content** and **browsing activity**. See [What Claude sees, and
where it goes](#what-claude-sees-and-where-it-goes).

#### Installing your own build (unsigned)

To run the add-on from your checkout instead (to try changes that aren't released yet, say), install the
`dist/ffclaude.xpi` that the installer builds. It isn't signed, so first let the browser accept unsigned add-ons:
open `about:config`, accept the warning, search for `xpinstall.signatures.required` and set it to **`false`**. Zen,
Firefox Developer Edition, Nightly, ESR, LibreWolf, Floorp and Waterfox respect this setting; regular Firefox ignores
it ([why, and what else you can do](#builds-from-source-arent-signed)). Then install `dist/ffclaude.xpi` the same way
(on Linux you can also run `zen-browser dist/ffclaude.xpi`). It has the same add-on id as the release, so it replaces
a release copy; and because it has the same `update_url`, a newer release replaces it in turn when the browser checks
for updates.

### 4. Restart Claude Code

Restart any running Claude Code sessions (or run `/mcp` in them) so they load the `zen-browser` tools.

That's it. Open the sidebar with the toolbar button, or press **Ctrl+Alt+C** (**Ctrl+Option+C** on a Mac).

## Using it from Claude Code (terminal)

Ask in plain words, for example:

> *Open the staging site in Zen and check that the signup form shows an error for a bad email address.*

The browser must be running with the add-on enabled. Claude Code then:

* calls `tabs_context` / `tabs_create`. New tabs open in an orange **Claude Code** tab group in your current window;
* looks with `computer` → `screenshot`, `read_page`, `find` and `get_page_text`;
* acts with clicks, typing, key presses, scrolling, `form_input`, `navigate` and `javascript_tool`;
* debugs with `read_console_messages` and `read_network_requests`;
* uploads local files into file inputs with `file_upload`.

In Claude Code the tools are named `mcp__zen-browser__<tool>`. Claude Code asks for your approval before it uses
them, as it does for any other tool, unless you allow them in its settings.

**Claude Code can only use tabs it opened, or tabs you gave it.** To hand over one of your own tabs, drag it into the
**Claude Code** group, or right-click the tab (or the toolbar button) and choose **Let Claude Code control this tab**.
To take it back, drag it out of the group or choose **Take this tab back from Claude Code**. The toolbar badge shows
how many tabs Claude Code controls.

## Using the sidebar

Click the toolbar button or press **Ctrl+Alt+C** (**Ctrl+Option+C** on a Mac). Type a request, and Claude works in the
tab you're looking at.

* The first time Claude acts on a site, you're asked to **Allow for this chat**, **Always allow** or **Deny**.
  *Allow for this chat* lasts until you start a new chat. You can turn the question off in Settings and review the
  sites you always allow.
* A chat works only in its own window: on the tab you were looking at when you sent a message, and on tabs it opens.
  Starting a new chat takes back the tabs the old one was given.
* Pick a model in Settings (Opus, Sonnet, Haiku, Fable, or your Claude Code default).
* Behind the scenes the sidebar runs a headless `claude -p` session on your login. That session has **no shell
  or file tools** (`--tools ""`), loads **none of your Claude Code settings, hooks or plugins**
  (`--setting-sources ""`), and runs in an empty folder. A malicious page therefore can't get it to touch your machine.
* Closing the sidebar while Claude is replying stops the reply, so nothing keeps acting on pages out of sight.

## Claude's tabs and tab groups

Claude's tabs live in their own tab group. Zen shows the group as a coloured label in the tab bar, with Claude's tabs
under it.

| Group | Holds | Label |
|---|---|---|
| **Claude Code** (orange) | tabs a terminal Claude Code session opened or was given | `Claude Code` when idle · `Claude Code ▶` while it acts · `Claude Code ⏸` (grey) after you press Stop |
| **Claude** (orange) | tabs the sidebar chat opened | `Claude`, with the same ▶ / ⏸ marks |

* **Drag a tab into the group** to hand it to Claude, and **drag it out** (or ungroup it) to take it back.
* The tab you're chatting about in the sidebar is shared with Claude **without** being moved. Only tabs Claude opens
  go into the **Claude** group.
* Pinned tabs and Zen Essentials are never moved into a group, because grouping would unpin them.
* If you rename a group, ffclaude stops changing its label. ffclaude only ever touches groups it created.
* When the browser restores your previous session, the groups come back with it, and the tabs in them belong to
  Claude again.
* To turn grouping off, untick *Group Claude's tabs in the tab bar* in the sidebar's Settings.

## Stopping Claude

While Claude reads or acts on a page, the page gets an orange glow and a **Claude: …** pill with a **Stop** button.
Stop blocks every further action in that tab, for both the sidebar and Claude Code (Claude can't close the tab
either), until you click **Let Claude continue** (or send a new sidebar message from that tab). It lasts until then,
even if the add-on updates or the browser restarts meanwhile. Only a real click counts: the page itself can't press
these buttons.

A web page can cover or hide that pill, so there are also controls in the browser itself, which no page can touch:

* right-click the tab, or the ffclaude toolbar button, and choose **Stop Claude in this tab**;
* a keyboard shortcut: give **Stop Claude in the current tab** a key in `about:addons` → ⚙ (gear icon) → **Manage
  Extension Shortcuts** (there's no default, to avoid clashing with your other shortcuts);
* in the sidebar, **Stop** ends Claude's reply.

A stopped tab's group label shows ⏸, and right-clicking the tab offers **Let Claude continue in this tab**.

## Security and privacy

Letting an AI drive your browser is powerful, so read this section carefully.

* **What stays local.** The add-on, the bridge and the Claude Code CLI all run on your machine. What Claude sees
  (page text, screenshots, tool results) goes to Anthropic as part of your Claude Code session, exactly as when
  Claude Code reads a file. ffclaude itself sends nothing anywhere else.
* **Treat web pages as untrusted.** Both the sidebar and the Claude Code instructions say so, but *prompt
  injection* (a page trying to steer Claude) is an unsolved problem. Watch what Claude does on pages you don't trust,
  and use Stop.
* **The sidebar is boxed in:** it has browser tools only, asks before acting on each new site, and is told to ask you
  before purchases, sending messages, posting, deleting, or entering personal data. It's told never to type passwords
  or payment details.
* **Terminal Claude Code has your normal Claude Code permissions** and can only use its own or shared tabs. There is
  no per-site prompt on this side; Claude Code's own tool-approval prompts are the gate.
* `javascript_tool` runs JavaScript in the page, with the page's own privileges and nothing more. On pages whose
  Content Security Policy blocks `eval` it doesn't run at all, and Claude uses the other tools there instead.
* **Not in private windows.** ffclaude can't be enabled in private windows, so nothing from them reaches Claude.
* **The link between Claude Code and the browser is private to your user account.** On Linux and macOS it's a
  Unix socket in a folder only you can open (mode 0700). On Windows it's a localhost TCP port: before anything else,
  each side proves it knows a random 256-bit secret stored in your profile folder, without sending the secret
  itself, so other users on the same PC can neither use the bridge nor pose as it.
* `file_upload` only reads files from the folder Claude Code started in, or the temp folder (see
  [Configuration](#configuration)). If Claude Code started in your home folder (or above it), that folder doesn't
  count, so your whole home folder isn't open to uploads. Links that lead outside these folders, hard links and
  network paths are refused, and a file that is swapped while it's being opened isn't read.
* Screenshots Claude saves to disk and the bridge log stay in ffclaude's cache folder.

Found a security problem? Please see [SECURITY.md](SECURITY.md).

### What Claude sees, and where it goes

ffclaude has no servers, no accounts and no telemetry. Everything it reads goes either to Claude, through your own
Claude Code session, or nowhere.

**Sent to Anthropic, as part of your Claude Code session** (under your Claude account's terms, like anything else
Claude Code reads):

* what Claude reads with the browser tools, and only from its own tabs or tabs you shared: page text and outlines,
  screenshots, console messages, the URLs of network requests, and the results of JavaScript it runs;
* from the sidebar, with each message you send: **the title and URL of the tab you're looking at**, so Claude knows
  which page you mean.

**Kept on your computer:**

* **Sidebar conversations.** Claude Code saves them like any other session, as transcripts in `~/.claude/projects/`,
  in a folder whose name ends in `sidebar-workdir`. That's what lets a chat continue after the sidebar closes. Delete
  that folder to remove them. The conversation shown in the sidebar itself is forgotten when the browser closes.
* **Settings** (model, sites you always allow) in the browser's storage for the add-on. Removing the add-on removes
  them.
* **Console messages and network requests** of Claude's tabs, in memory only, while they're Claude's. URL parameters
  that look like secrets (`token`, `key`, `session`, …) are replaced by `REDACTED`. Nothing is recorded for your
  other tabs: ffclaude only listens to the tabs Claude is using.
* The bridge log (`bridge.log` in ffclaude's cache folder), which records what happened but never page content.

Firefox checks this project's GitHub releases for add-on updates, as it does for any add-on with an update URL.

## Known issues and limitations

### Builds from source aren't signed

The add-on on the [GitHub releases](https://github.com/vwillcox/ffclaude/releases) is signed by Mozilla (since
0.0.2) and installs anywhere. It's signed as *unlisted*, so it has no page on addons.mozilla.org: get it from GitHub.

A build of your own checkout (`dist/ffclaude.xpi`, or the `extension` folder) isn't signed. Mozilla only lets
unsigned add-ons into browsers that allow it (`xpinstall.signatures.required = false`): Zen, Firefox Developer
Edition, Nightly, ESR, unbranded builds, LibreWolf, Floorp and Waterfox. **Regular Firefox refuses them**, whatever
that setting says (checked in Firefox 161: the add-on never starts). To run your own build there:

* load it for the current session from `about:debugging` → *This Firefox* → *Load Temporary Add-on…* →
  `extension/manifest.json` (it's removed when Firefox restarts);
* or sign your own copy: change the add-on id (`browser_specific_settings.gecko.id` in `extension/manifest.json`),
  create API keys on [addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/), then run
  `npx web-ext sign --channel=unlisted --source-dir extension`. Unlisted signing is automatic and private, but if
  you change the id, also change `EXT_ID` in `install.py` and run it again.

### Mostly used in Zen

ffclaude was developed and is used day to day in **Zen 1.25.1b on Linux** (Arch). Its end-to-end tests, which drive
every tool in a real browser, also pass in:

* **Linux:** Firefox 161.0.1 (as a temporary add-on), Firefox Developer Edition 162, Nightly 164, ESR 153.8,
  LibreWolf 161.0.1, Floorp 12.21.4 and Waterfox 153.9;
* **macOS 27** (Apple silicon): Zen 1.24.3b, where it has also been installed and used by hand;
* **Windows** (GitHub's Windows Server runners): Zen 1.26b, Firefox 162 (as a temporary add-on) and Firefox
  Developer Edition 163.

The tests don't cover a browser's own look and feel (for example how it shows tab groups), so small differences are
possible: [compatibility reports](https://github.com/vwillcox/ffclaude/issues/new?template=compatibility_report.yml)
are very welcome. Zen behaviour that ffclaude already allows for:

* Zen opens links from other apps in a "Little Zen" window. ffclaude never puts Claude's tabs there.
* Zen turns Firefox's tab groups off by default, but the add-on API still works and Zen shows the groups as labels in
  its vertical tab bar. Long labels get cut off at about 165 px.
* With Zen's window sync on, Claude's tabs go into a group in your current window instead of a separate window.

### macOS and Windows: what has been tried

The installer, the native host and the MCP server are written for all three systems, and the automated tests
(`tests/test_portable.py`, plus the installer) run on Linux, macOS and Windows in CI. On macOS the full end-to-end
suite also passes in a real (headless) Zen, over both link types, and ffclaude has been installed and used by
hand in Zen on macOS. On Windows the end-to-end suite passes in CI in headless Zen, Firefox and Firefox Developer
Edition, through the same registry entry, `.bat` launcher and localhost-TCP link the installer sets up. Not tried
there yet: the sidebar chat (it starts `claude.exe` with your login, which CI can't do) and installing by hand. If
you use Windows, a [compatibility report](https://github.com/vwillcox/ffclaude/issues/new?template=compatibility_report.yml)
would help. Specific things to know:

* **Windows:** Claude Code's native build (`claude.exe`) is preferred. npm's `claude.cmd` is handled by running the
  Node script it wraps, because cmd.exe mangles the arguments the sidebar needs. Windows has no gentle "interrupt"
  for a child process, so **Stop** in the sidebar ends the reply at once (the chat can still continue). Use the
  python.org installer for Python if you can; Microsoft Store Python redirects some app-data folders.
* **macOS:** browsers started from the Dock get a minimal `PATH`. The installer records yours so the sidebar can find
  `claude` and `node`. If you install Claude Code later, run `python3 install.py` again.

### Flatpak and Snap browsers

Sandboxed browsers can't start programs outside the sandbox the usual way, so the bridge won't start in them:

* **Flatpak** (for example `app.zen_browser.zen`): not supported yet. Use Zen's tarball, AppImage or a distribution
  package instead. (Advanced users: it can be made to work with `flatpak-spawn --host` and
  `flatpak override --user --talk-name=org.freedesktop.Flatpak <app-id>`, which weakens the sandbox.)
* **Snap Firefox** (Ubuntu's default) supports native messaging through a desktop portal and may ask you to allow
  it. Untested.

The installer warns you if it finds one of these.

### Input is simulated

Chrome lets its extensions send real ("trusted") input through the debugger protocol. Firefox has no such API for
add-ons, so ffclaude simulates input with DOM events. Clicking, typing (including in React/Vue inputs), keys like
Enter, Tab, Backspace and the arrows, scrolling, and drag and drop all work on ordinary sites. However:

* canvas-based apps (Google Docs, Figma, games) and sites that ignore synthetic events may not respond;
* CSS `:hover` styles don't trigger;
* native `<select>` popups and the browser's context menu don't open (use `form_input`);
* clipboard shortcuts (copy and paste) can't be performed.

### Other limitations

* **Cross-origin iframes** can't be read or clicked into. Same-origin iframes and shadow DOM work.
* `find` is a keyword search, not an AI search.
* There's no GIF recorder.
* Some pages can't be scripted by any add-on: `about:` pages, addons.mozilla.org, reader view and the PDF viewer.
* The add-on uses Manifest V2, which Firefox continues to support.
* The sidebar and Claude Code both use your Claude plan's usage limits.

## Configuration

| Where | What |
|---|---|
| Config file | Linux/macOS: `~/.config/ffclaude/config.json` · Windows: `%APPDATA%\ffclaude\config.json`. Keys: `claude_path` (the `claude` CLI the sidebar runs) and `path` (extra `PATH` for it). Written by `install.py`. |
| Log | Linux/macOS: `~/.cache/ffclaude/bridge.log` · Windows: `%LOCALAPPDATA%\ffclaude\cache\bridge.log` |
| `FFCLAUDE_UPLOAD_ROOTS` | Extra folders `file_upload` may read from, separated by `:` (`;` on Windows). |
| `FFCLAUDE_MCP_NAME` | MCP server name `install.py` registers (default `zen-browser`). |
| `FFCLAUDE_DEBUG=1` | Verbose bridge log. |
| `FFCLAUDE_IDLE_TIMEOUT` | Seconds before an idle sidebar session is stopped (default 600). The next message resumes the conversation. |
| `FFCLAUDE_TRANSPORT=tcp` | Use the localhost-TCP link everywhere (it's the default on Windows; mainly for testing). |

The `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME` and `XDG_RUNTIME_DIR` variables are respected on Linux and macOS.

## Troubleshooting

Start with **`python3 install.py --diagnose`** (Windows: `py install.py --diagnose`). It changes nothing and prints
your versions, where the native host is registered (and whether that registration points at this folder), whether
Claude Code has the `zen-browser` server, and whether a browser is connected to the bridge right now.

* **The sidebar says the bridge isn't connected.** Run the installer again, then restart the browser. Check the
  bridge log (see above) and the Browser Console (Ctrl+Shift+J).
* **Claude Code says it can't reach the browser.** The browser must be running with the add-on enabled.
  `claude mcp get zen-browser` should list the server. Run `/mcp` in Claude Code to reconnect.
* **The sidebar can't find `claude`.** Set `claude_path` in the config file, or run the installer again from a
  terminal where `claude` works.
* **`file_upload` refuses a file.** Copy the file into the folder Claude Code was started in (a project folder:
  your home folder doesn't count), or add its folder to `FFCLAUDE_UPLOAD_ROOTS`. A file with hard links can't be
  uploaded; upload a copy of it.
* **Clicks or typing do nothing on a site.** See [Input is simulated](#input-is-simulated). Try asking Claude to use
  `form_input`, keyboard actions or `javascript_tool` instead.

Still stuck? See [Getting help](#getting-help-ideas-and-bug-reports).

## Uninstall

```bash
python3 install.py --uninstall        # Windows: py install.py --uninstall
```

This removes the native-messaging registration and the Claude Code MCP server. Then remove the add-on in
`about:addons`. Your settings and logs stay in the config and cache folders until you delete them.

## Getting help, ideas and bug reports

| You want to… | Go to |
|---|---|
| ask a question or get help setting up | [Discussions → Q&A](https://github.com/vwillcox/ffclaude/discussions/categories/q-a) |
| suggest a feature or talk through an idea | [Discussions → Ideas](https://github.com/vwillcox/ffclaude/discussions/categories/ideas) |
| show a workflow or prompt that works well | [Discussions → Show and tell](https://github.com/vwillcox/ffclaude/discussions/categories/show-and-tell) |
| report something that's broken | [Bug report](https://github.com/vwillcox/ffclaude/issues/new?template=bug_report.yml) |
| say how it works in your browser or OS | [Compatibility report](https://github.com/vwillcox/ffclaude/issues/new?template=compatibility_report.yml) (successes too!) |
| report a security problem | [privately, through a security advisory](https://github.com/vwillcox/ffclaude/security/advisories/new) (see [SECURITY.md](SECURITY.md)) |

Bug reports ask for the output of `python3 install.py --diagnose`, the browser and how it's installed, and the
relevant log lines. Please check logs and screenshots for anything private before posting them.

## Development

```
extension/            the add-on (Manifest V2, plain JavaScript, no build step)
  manifest.json
  background.js       tool executor, tab scoping and groups, bridge connection, chat relay, site permissions
  content.js          page outline, element search, simulated input, forms, JS evaluation, console capture, indicator
  early.js            console capture from the first line of a page (registered only while Claude has tabs)
  tools.json          tool definitions shared by the add-on and the MCP server
  sidebar/            chat UI
native-host/
  ffclaude_bridge.py  native-messaging host + MCP server + headless Claude Code runner (Python standard library only)
install.py            cross-platform installer / uninstaller
docs/PROTOCOL.md      every message format between the pieces
tests/                unit, cross-platform and end-to-end tests
tools/screenshots.py  regenerates docs/screenshots from a headless Zen
```

```bash
python3 -m unittest tests/test_portable.py   # host + MCP server round trip, every transport (Linux, macOS, Windows)
python3 -m unittest tests/test_bridge.py     # bridge, MCP server and chat runner in depth (Linux, macOS)
python3 tests/e2e.py                         # real headless Zen + add-on + bridge, through MCP (~1 min; any OS)
python3 tests/e2e.py --transport tcp         # the same over the Windows-style TCP link
python3 tests/e2e.py --browser /path/to/librewolf   # any other Firefox-based browser
python3 tests/e2e.py --browser /path/to/firefox --temporary-addon  # regular Firefox (loads it like about:debugging)
python3 tests/e2e.py --with-claude           # also lets a real `claude -p` (Haiku, your login) drive it
python3 tools/screenshots.py                 # refresh the README screenshots (one Haiku request)
```

The end-to-end test and the screenshot script use a throwaway profile and runtime folder, so they don't touch your
browser. (On macOS, where the browser ignores `$HOME`, the end-to-end test briefly registers a uniquely named native
host, `ffclaude_e2e_<pid>`, in `~/Library/Application Support/Mozilla` and removes it afterwards. On Windows it does
the same under `HKEY_CURRENT_USER\Software\Mozilla\NativeMessagingHosts`.)
`python3 install.py --package-only` just builds `dist/ffclaude.xpi` without installing anything.

GitHub Actions runs the unit tests on Linux, macOS and Windows (Python 3.9 and 3.13), and runs the end-to-end test
on Linux against the latest Zen, Firefox, Firefox ESR and Firefox Developer Edition, and on Windows against the
latest Zen, Firefox and Firefox Developer Edition.

Releases (version bumps, Mozilla signing, GitHub releases) are automated: see [docs/RELEASING.md](docs/RELEASING.md).

Issues and pull requests are welcome. For bigger changes, please open an issue first.

## License

[Mozilla Public License 2.0](LICENSE).

ffclaude is an independent project. Anthropic didn't make it and doesn't endorse it. "Claude" and "Claude Code"
are trademarks of Anthropic. Zen and Firefox are trademarks of their respective owners.
