#!/usr/bin/env bash
# Publishes this checkout to npm from a job of release.yml: the same version
# and files under every name below.
#
# A name that already has the version is left alone, and one that fails does
# not stop the next, so running this again for the same tag publishes only what
# is missing. It exits 1, naming them, when any name still lacks the version.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# The name in package.json, then the ones earlier releases went out under. An
# install under one of those follows its own name, so it only learns of the new
# one from a release published there (packageUpdateCommand in src/updater).
NAMES=("$(node -p 'require("./package.json").name')" gloomberb @gloom-sh/terminal)
VERSION="$(node -p 'require("./package.json").version')"

on_npm() {
  npm view "$1@$VERSION" version >/dev/null 2>&1
}

publish() {
  npm pkg set "name=$1" && npm publish --access public --provenance
}

original="$(mktemp)"
cp package.json "$original"
trap 'cp "$original" package.json; rm -f "$original"' EXIT

missing=()
for name in "${NAMES[@]}"; do
  if on_npm "$name"; then
    echo "$name@$VERSION is already on npm."
  elif ! publish "$name"; then
    # The provenance log answers 409 now and then, whether or not the version got through.
    sleep 30
    if on_npm "$name"; then
      echo "$name@$VERSION is on npm after the failed publish."
    else
      echo "Publish failed and $name@$VERSION is not on npm; trying once more."
      publish "$name" || missing+=("$name")
    fi
  fi
done

if [ "${#missing[@]}" -gt 0 ]; then
  echo "::error title=npm::$VERSION is not on npm as ${missing[*]}. When the cause is fixed, 'gh workflow run release.yml --ref v$VERSION -f tag=v$VERSION' publishes what is missing and nothing else." >&2
  exit 1
fi
