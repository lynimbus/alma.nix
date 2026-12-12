#!/usr/bin/env bash
# Move the Alma pin in pkgs/alma.nix to the newest release.
#
# Reads electron-updater's feed, the file Alma itself checks for updates. Its
# name is fixed behind the `releases/latest/download/` redirect, so this needs
# no GitHub API request, no token and no anonymous API quota. The archive's
# digest is published in that same feed, so a bump transfers a few KB instead
# of the 300MB archive. Pass --build to build the new pin afterwards.
set -euo pipefail

feed=${ALMA_FEED:-https://github.com/yetone/alma-releases/releases/latest/download/latest-linux.yml}
root=$(dirname "$(readlink -f "$0")")
file=$root/pkgs/alma.nix

yml=$(curl -fsSL "$feed")
version=$(printf '%s\n' "$yml" | sed -n 's/^version: *//p' | head -1)
asset="alma-$version-linux-x64.zip"
sha512=$(printf '%s\n' "$yml" | awk -v want="$asset" '
  $1 == "-" && $2 == "url:" { listed = ($3 == want); next }
  listed && $1 == "sha512:" { print $2; exit }
')

pinned() {
  # -F, not -E: the base64 sha512 carries '+' and '/' that ERE would read
  # as quantifiers and the check would fail on its own output.
  grep -qF "  version ? \"$version\"" "$file" && grep -qF "  hash ? \"sha512-$sha512\"" "$file"
}

if pinned; then
  echo "update: already pinned to $version"
else
  sed -i -E "s|^  version \? \"[^\"]*\"(,?)$|  version ? \"$version\"\1|" "$file"
  sed -i -E "s|^  hash \? \"[^\"]*\"(,?)$|  hash ? \"sha512-$sha512\"\1|" "$file"
  if ! pinned; then
    echo "update: failed to pin $version in $file" >&2
    exit 1
  fi
  echo "update: pinned alma $version"
fi

if [ "${1:-}" = "--build" ]; then
  cd "$root"
  nix build --no-link .#alma
fi
