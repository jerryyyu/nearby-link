#!/bin/sh
# Packs the npm archive, unpacks it in a scratch directory and checks the
# Swift package it ships: the manifest resolves (`swift package describe`)
# and the package builds, as a SwiftPM consumer would see it. Also loads the
# ESM build from the unpacked archive in Node.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/nearby-link-pack.XXXXXX")
cd "$root"
tarball=$(npm pack --silent --pack-destination "$work" | tail -n 1)
tar -xzf "$work/$tarball" -C "$work"
cd "$work/package"
swift package describe > /dev/null
echo "ok swift package describe"
swift build
echo "ok swift build"
node -e 'import("./dist/esm/testing.js").then(() => console.log("ok node import dist/esm/testing.js"))'
echo "checked $work/$tarball"
