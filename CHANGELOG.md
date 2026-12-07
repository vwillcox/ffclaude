# Changelog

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
