#!/usr/bin/env python3
"""
Release helper for ffclaude (standard library only). See docs/RELEASING.md.

    python3 tools/release.py bump 0.0.2     # set the version everywhere; CHANGELOG "Unreleased" becomes "0.0.2 (date)"
    python3 tools/release.py check v0.0.2   # versions agree with each other (and with the tag, if given)
    python3 tools/release.py version        # print the current version
    python3 tools/release.py assets v0.0.2 web-ext-artifacts dist/release
                                            # signed .xpi -> ffclaude-0.0.2.xpi, plus updates.json and notes.md

The release workflow (.github/workflows/release.yml) runs check and assets; you run bump.
"""
import datetime
import hashlib
import json
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MANIFEST = os.path.join(ROOT, "extension", "manifest.json")
BRIDGE = os.path.join(ROOT, "native-host", "ffclaude_bridge.py")
README = os.path.join(ROOT, "README.md")
CHANGELOG = os.path.join(ROOT, "CHANGELOG.md")
REPO = os.environ.get("GITHUB_REPOSITORY") or "vwillcox/ffclaude"

VERSION_RE = r"\d+\.\d+\.\d+"  # Firefox allows more forms; ffclaude keeps to X.Y.Z
BRIDGE_RE = re.compile(r'^VERSION = "([^"]*)"$', re.M)
BADGE_RE = re.compile(r"badge/version-(%s)-" % VERSION_RE)
PREVIEW_RE = re.compile(r"\*\*ffclaude (%s) is an early preview\.\*\*" % VERSION_RE)


def fail(msg):
    # "::error::" shows up as an annotation on GitHub Actions and reads fine in a terminal.
    print("::error::" + msg, file=sys.stderr)
    sys.exit(1)


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def write(path, text):
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def manifest():
    return json.loads(read(MANIFEST))


def versions():
    """Every place that names the version, and what it says."""
    found = {"extension/manifest.json": manifest().get("version")}
    m = BRIDGE_RE.search(read(BRIDGE))
    found["native-host/ffclaude_bridge.py"] = m and m.group(1)
    readme = read(README)
    m = BADGE_RE.search(readme)
    found["README.md (badge)"] = m and m.group(1)
    m = PREVIEW_RE.search(readme)
    found["README.md (preview note)"] = m and m.group(1)
    return found


def changelog_section(version):
    """The CHANGELOG entries under '## <version> (...)', without the heading."""
    text = read(CHANGELOG)
    m = re.search(r"^## %s \(.*?\)\n(.*?)(?=^## |\Z)" % re.escape(version), text, re.M | re.S)
    return m.group(1).strip() if m else None


def parse_tag(tag):
    if not re.fullmatch("v" + VERSION_RE, tag or ""):
        fail("%r isn't a release tag like v1.2.3" % tag)
    return tag[1:]


def check(tag=""):
    found = versions()
    distinct = set(found.values())
    if None in distinct or len(distinct) != 1:
        fail("Version numbers disagree: %s. Run: python3 tools/release.py bump X.Y.Z"
             % ", ".join("%s=%s" % kv for kv in found.items()))
    version = distinct.pop()
    if tag:
        if parse_tag(tag) != version:
            fail("Tag %s doesn't match version %s in the code. Bump the version first, or fix the tag." % (tag, version))
        if not changelog_section(version):
            fail("CHANGELOG.md has no '## %s (date)' section with entries." % version)
    print("ok: version %s everywhere%s" % (version, " and in the tag" if tag else ""))
    return version


def bump(version):
    if not re.fullmatch(VERSION_RE, version):
        fail("%r isn't a version like 1.2.3" % version)
    text = read(CHANGELOG)
    m = re.search(r"^## Unreleased\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    if not m or not m.group(1).strip():
        fail("CHANGELOG.md needs a '## Unreleased' section listing the changes in this release.")
    if re.search(r"^## %s \(" % re.escape(version), text, re.M):
        fail("CHANGELOG.md already has a section for %s." % version)
    write(CHANGELOG, text.replace("## Unreleased\n", "## %s (%s)\n" % (version, datetime.date.today()), 1))

    text = read(MANIFEST)  # edit the text, not re-dump the JSON, to keep its layout
    text, n = re.subn(r'("version"\s*:\s*")[^"]*(")', r"\g<1>%s\g<2>" % version, text, count=1)
    if n != 1:
        fail("couldn't find the version in extension/manifest.json")
    write(MANIFEST, text)
    text, n = BRIDGE_RE.subn('VERSION = "%s"' % version, read(BRIDGE), count=1)
    if n != 1:
        fail("couldn't find VERSION in native-host/ffclaude_bridge.py")
    write(BRIDGE, text)
    text = BADGE_RE.sub("badge/version-%s-" % version, read(README))
    text = PREVIEW_RE.sub("**ffclaude %s is an early preview.**" % version, text)
    write(README, text)
    check()
    print("Next: review the changes (git diff), then\n"
          "  git commit -am 'Release %s' && git tag v%s && git push origin main v%s" % (version, version, version))


def assets(tag, source, out_dir):
    """Turns the signed .xpi into the release files: ffclaude-<version>.xpi, updates.json and notes.md."""
    version = check(tag)
    if os.path.isdir(source):
        xpis = [os.path.join(source, n) for n in os.listdir(source) if n.endswith(".xpi")]
        if len(xpis) != 1:
            fail("expected one .xpi in %s, found %d" % (source, len(xpis)))
        source = xpis[0]
    os.makedirs(out_dir, exist_ok=True)
    name = "ffclaude-%s.xpi" % version
    xpi = os.path.join(out_dir, name)
    shutil.copyfile(source, xpi)
    with open(xpi, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()

    gecko = manifest()["browser_specific_settings"]["gecko"]
    # Firefox fetches this from the add-on's update_url (the latest release's updates.json) to update itself.
    updates = {"addons": {gecko["id"]: {"updates": [{
        "version": version,
        "update_link": "https://github.com/%s/releases/download/%s/%s" % (REPO, tag, name),
        "update_hash": "sha256:" + digest,
        "browser_specific_settings": {"gecko": {"strict_min_version": gecko.get("strict_min_version", "142.0")}},
    }]}}}
    write(os.path.join(out_dir, "updates.json"), json.dumps(updates, indent=2) + "\n")

    notes = """%s

## Installing

1. Get the code for this release (`git clone https://github.com/%s.git`, or download the source zip below) and run
   `python3 install.py` in it (`py install.py` on Windows). It sets up the bridge and the Claude Code tools.
2. Open **%s** below in your browser and click **Add**. It's signed by Mozilla, so it installs in regular Firefox as
   well as Zen, Firefox Developer Edition, LibreWolf, Floorp and Waterfox, with no `about:config` change.
3. Restart your Claude Code sessions.

Copies installed from a release update themselves. After an update, `git pull` and run `install.py` again so the
bridge matches the add-on.

SHA-256 of %s: `%s`
""" % (changelog_section(version), REPO, name, name, digest)
    write(os.path.join(out_dir, "notes.md"), notes)
    print("release files in %s: %s, updates.json, notes.md" % (out_dir, name))


def main(argv):
    if len(argv) >= 2 and argv[0] == "bump":
        return bump(argv[1])
    if argv and argv[0] == "check":
        return check(argv[1] if len(argv) > 1 else "")
    if argv == ["version"]:
        return print(manifest()["version"])
    if len(argv) == 4 and argv[0] == "assets":
        return assets(*argv[1:])
    sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
