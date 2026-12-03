#!/bin/zsh
# Package the extension as an unsigned .xpi for Firefox Developer Edition.
set -e
cd "${0:A:h}/.."
mkdir -p dist
rm -f dist/firefox-bridge.xpi
(cd extension && zip -qr ../dist/firefox-bridge.xpi .)
print "Built dist/firefox-bridge.xpi"
