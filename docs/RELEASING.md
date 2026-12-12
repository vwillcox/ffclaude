# Releasing ffclaude

Releases are built by [`.github/workflows/release.yml`](../.github/workflows/release.yml). Pushing a version tag
runs every test, has addons.mozilla.org (AMO) sign the add-on, and publishes a GitHub release with the signed
`.xpi`. Signing is free. A signed add-on installs in regular Firefox, and in Zen and the other forks, without
anyone changing `about:config`.

The add-on is signed as **unlisted**: Mozilla signs it, but it doesn't appear on addons.mozilla.org. People get it
from the GitHub release, and installed copies update themselves from there.

## One-time setup (about 10 minutes)

1. **Mozilla account.** Sign in to the [AMO Developer Hub](https://addons.mozilla.org/developers/) (create a free
   Mozilla account if you don't have one) and accept the Firefox Add-on Distribution Agreement when it asks.
2. **API keys.** Open [Manage API Keys](https://addons.mozilla.org/developers/addon/api/key/) and generate
   credentials. You get a **JWT issuer** (it looks like `user:12345678:123`) and a **JWT secret**.
3. **Save them as repository secrets.** They never appear in the repository or in workflow logs:

   ```bash
   gh secret set AMO_JWT_ISSUER -R vwillcox/ffclaude   # paste the JWT issuer when asked
   gh secret set AMO_JWT_SECRET -R vwillcox/ffclaude   # paste the JWT secret when asked
   ```

   (Or on GitHub: **Settings → Secrets and variables → Actions → New repository secret**.) Don't paste the keys
   into a chat, an issue or a commit.
4. **Optional dry run.** On GitHub, open **Actions → release → Run workflow**. It runs the whole test suite and
   Mozilla's add-on linter, and builds the release files (unsigned) as a downloadable artifact. Nothing is signed
   or published.

## Making a release

1. Check that `CHANGELOG.md` starts with a `## Unreleased` section describing the changes.
2. Set the new version everywhere (the add-on, the bridge, the README) and date the changelog section:

   ```bash
   python3 tools/release.py bump 0.0.2
   ```

3. Look over `git diff`, then commit, tag and push:

   ```bash
   git commit -am "Release 0.0.2" && git tag v0.0.2 && git push origin main v0.0.2
   ```

4. Watch **Actions → release**. The workflow:
   1. runs the tests (unit tests on Linux and Windows; end-to-end tests in Zen, Firefox, Firefox ESR and Firefox
      Developer Edition on Linux, and in Zen, Firefox and Firefox Developer Edition on Windows). If any fail,
      nothing is signed. The macOS unit tests run on every push but not here:
      GitHub's macOS runners are often short of capacity, and a release shouldn't wait for one;
   2. checks that the tag matches the version in the code and that the changelog has a section for it;
   3. runs Mozilla's add-on linter;
   4. uploads the add-on to AMO for unlisted signing and waits up to 30 minutes for the signed file;
   5. checks the file really is signed, then publishes the GitHub release: `ffclaude-0.0.2.xpi`, `updates.json`, and
      the changelog section as notes.

Installed copies check the add-on's `update_url` (the latest release's `updates.json`) about once a day and update
themselves. To check straight away: `about:addons` → gear icon → **Check for Updates**. After an update, users
should `git pull` and re-run `install.py` so the bridge matches the add-on.

## How the workflow is protected

Whatever this workflow publishes reaches every installed copy through auto-update, so it is built to limit what a
compromised tool could do:

* **No job holds both the signing keys and the right to publish.** The `sign` job is the only one that sees the AMO
  keys, and it can't write to the repository. The `publish` job is the only one that can create releases; it runs
  no npm code and never sees the keys. They pass the signed file between them as a workflow artifact.
* **Third-party code is pinned.** GitHub's actions are pinned by commit SHA (the version is in the comment next to
  each), and web-ext by exact version (`WEB_EXT` at the top of `release.yml`). To update one, change the pin on
  purpose and do a dry run first. Dependabot ([`.github/dependabot.yml`](../.github/dependabot.yml)) proposes action
  updates at most once a month, in one pull request, for releases at least 7 days old; the tests run on it and
  nothing changes until you merge it. web-ext isn't covered: check its
  [releases](https://github.com/mozilla/web-ext/releases) now and then, prefer one that's been out a week or more,
  and do a dry run before merging the change. web-ext's own dependencies still come from npm's version ranges; a
  lockfile would pin those too.
* **The publish job refuses unsigned files.**

Two optional settings on GitHub make it stronger. Only the repository owner can change them:

1. **Protect the `release` environment.** The `sign` job runs in an environment called `release`. GitHub creates
   it on the first tagged run; to protect that run too, create it first (**Settings → Environments → New
   environment**, name it `release`). There, add yourself as a *required reviewer*, so each signing waits for your
   approval, and limit *deployment branches and tags* to `v*` tags. Then move the AMO keys into it, so no other
   workflow can read them:

   ```bash
   gh secret set AMO_JWT_ISSUER --env release -R vwillcox/ffclaude   # paste the JWT issuer when asked
   gh secret set AMO_JWT_SECRET --env release -R vwillcox/ffclaude   # paste the JWT secret when asked
   gh secret delete AMO_JWT_ISSUER -R vwillcox/ffclaude              # then remove the repository copies
   gh secret delete AMO_JWT_SECRET -R vwillcox/ffclaude
   ```
2. **Protect release tags.** Add a tag ruleset for `v*` (**Settings → Rules → Rulesets**) so only you can create,
   move or delete release tags.

## Things to know

* **A version number can be signed only once.** If a release goes wrong after the upload, fix it and release the
  next version. Don't reuse the number.
* **Mozilla can hold an add-on for manual review**, so signing occasionally takes longer than the workflow waits.
  The version is still uploaded. When it's approved, download the signed file from the add-on's page in the
  Developer Hub and publish it by hand. Until approval, that page offers your **unsigned** upload under the same
  name, so check the download first: a signed file has a `META-INF/` folder (`cose.sig`, `mozilla.rsa`):

  ```bash
  unzip -l ~/Downloads/the-signed-file.xpi | grep META-INF/   # no output = not signed yet; don't publish it
  python3 tools/release.py assets v0.0.2 ~/Downloads/the-signed-file.xpi dist/release
  gh release create v0.0.2 --verify-tag --title "ffclaude 0.0.2" --notes-file dist/release/notes.md \
      dist/release/ffclaude-0.0.2.xpi dist/release/updates.json
  ```

* **The first upload ties the add-on id `ffclaude@ffclaude.local` to your AMO account.** Keep that id: the
  native-host registration (`install.py`) only lets that id talk to the bridge.
* **What a reviewer may ask about.** `javascript_tool` runs JavaScript it receives at runtime, and Mozilla's
  policies restrict running remote code. The answer is that the user directs it, like a userscript manager.
  Reviewers may also ask about `<all_urls>` together with `nativeMessaging`, and about the declared data
  collection (`websiteContent`).
* **Listing on addons.mozilla.org instead** (a public page and updates through AMO) is a different setup. You
  would remove `update_url` from `manifest.json`, because AMO updates listed add-ons itself. You would sign with
  `--channel listed` and listing details, expect a human review, and probably need a privacy policy. None of this
  is set up here.
* **Unsigned builds still work** the old way (`install.py`, then the `about:config` change) in Zen, Firefox
  Developer Edition, Nightly, ESR, LibreWolf, Floorp and Waterfox.
