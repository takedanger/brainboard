#!/bin/zsh
# Publish the vault's Brainboard plugin as a GitHub release, so BRAT can install it on the phone.
#
#   ./release.sh          publish the version already in the vault's manifest.json
#   ./release.sh 0.1.1    set that version in the vault's manifest.json first, then publish
#
# The vault copy is the working copy (edit and test there); this repo is only the shipping crate.
set -euo pipefail

SRC="$HOME/Library/CloudStorage/Dropbox/Obsidian/Second Brain/.obsidian/plugins/brainboard"
cd "${0:A:h}"

if [[ $# -gt 0 ]]; then
  python3 - "$SRC/manifest.json" "$1" <<'PY'
import json, sys
path, version = sys.argv[1], sys.argv[2]
with open(path) as f:
    m = json.load(f)
m["version"] = version
with open(path, "w") as f:
    json.dump(m, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY
fi

cp "$SRC"/{main.js,manifest.json,styles.css} .
V=$(python3 -c 'import json; print(json.load(open("manifest.json"))["version"])')

# First run: create the GitHub repo and push.
if ! git remote get-url origin >/dev/null 2>&1; then
  git add -A
  git diff --cached --quiet || git commit -q -m "Brainboard $V"
  gh repo create brainboard --public --source . --push \
    --description "Ted's Obsidian dashboard plugin (installed via BRAT)"
fi

if gh release view "$V" >/dev/null 2>&1; then
  echo "Release $V already exists. Bump it: ./release.sh <new version>"
  exit 1
fi

git add -A
git diff --cached --quiet || git commit -q -m "Brainboard $V"
git push -q
gh release create "$V" main.js manifest.json styles.css --title "$V" --notes "Brainboard $V"
echo "Published $V. On the phone: BRAT → Check for updates."
