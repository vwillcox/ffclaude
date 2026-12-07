# Security

ffclaude lets an AI read and act on web pages and run JavaScript in them, so security reports are very welcome.

**Please don't report security problems in public issues.** Use GitHub's private vulnerability reporting instead
(the repository's **Security** tab → **Report a vulnerability**). Include what an attacker can do, the steps to
reproduce it, and your OS, browser and ffclaude version.

Problems that are especially worth reporting:

* a web page getting code run in the add-on's own context, or changing its settings (for example the per-site
  permissions);
* a web page steering the sidebar's Claude session into using tools on another site without a permission prompt;
* another local user or program connecting to the bridge, or reading what passes over it;
* `file_upload` reading files outside the allowed folders.

*Prompt injection* in itself (a page asking Claude to do something) is a known, unsolved problem with any AI agent.
It's still worth reporting if ffclaude's own safeguards fail to contain it.

This is a hobby project with no guaranteed response time, but reports will be looked at as soon as possible.
