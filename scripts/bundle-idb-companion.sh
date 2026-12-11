#!/usr/bin/env bash
#
# Bundles Meta's idb_companion for a notarization-compliant app bundle.
# Usage: scripts/bundle-idb-companion.sh [--dest <dir>] [--source <path>]
#        [--sign <identity>] [--entitlements <plist>]
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PROJECT_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"

DEST="vendor/idb"
SOURCE=""
SIGN_IDENTITY=""
ENTITLEMENTS=""
MAX_PARENT_DEPTH=4

usage() {
  cat <<'EOF'
Usage: scripts/bundle-idb-companion.sh [options]

Options:
  --dest <dir>             Output directory that holds Helpers/ and Frameworks/
                           (default: vendor/idb). Its contents are what you copy
                           into MyApp.app/Contents.
  --source <path>          idb_companion binary, Homebrew prefix (opt or Cellar),
                           or Xcode build output directory. Auto-detected when
                           omitted.
  --sign <identity>        codesign identity; "-" signs ad-hoc. Every nested
                           Mach-O, .dylib, .framework, and SimulatorFrameworkBridge
                           is signed before Helpers/idb_companion, inside-out.
                           A real identity also enables the hardened runtime and
                           a timestamp.
  --entitlements <plist>   Entitlements plist passed to codesign when signing
                           Helpers/idb_companion. Requires --sign.
  -h, --help               Print this help.

The layout matches Apple's notarization rules:

  <dest>/Helpers/idb_companion
  <dest>/Frameworks/*.framework
  <dest>/LICENSE-facebook-idb.txt

Dropping Helpers/ and Frameworks/ into MyApp.app/Contents works out of the box:
the bundled binary carries the rpath @executable_path/../Frameworks.
EOF
}

log() {
  printf '%s\n' "$*"
}

warn() {
  printf 'warning: %s\n' "$*" >&2
}

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

need_value() {
  [ "$#" -ge 2 ] || fail "missing value for $1"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dest)
      need_value "$@"
      DEST="$2"
      shift 2
      ;;
    --source)
      need_value "$@"
      SOURCE="$2"
      shift 2
      ;;
    --sign)
      need_value "$@"
      SIGN_IDENTITY="$2"
      shift 2
      ;;
    --entitlements)
      need_value "$@"
      ENTITLEMENTS="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

if [ -n "$ENTITLEMENTS" ] && [ -z "$SIGN_IDENTITY" ]; then
  fail "--entitlements requires --sign, because codesign needs an identity to embed it"
fi
if [ -n "$ENTITLEMENTS" ] && [ ! -f "$ENTITLEMENTS" ]; then
  fail "--entitlements names no file: $ENTITLEMENTS"
fi

has_tool() {
  command -v "$1" >/dev/null 2>&1
}

# Resolves a symlink chain with readlink, which macOS ships without -f.
real_path() {
  target="$1"
  hops=0
  while [ -L "$target" ]; do
    hops=$((hops + 1))
    if [ "$hops" -gt 40 ]; then
      printf 'error: symlink loop while resolving %s\n' "$1" >&2
      return 1
    fi
    link="$(readlink "$target")"
    case "$link" in
      /*) target="$link" ;;
      *) target="$(dirname "$target")/$link" ;;
    esac
  done
  printf '%s\n' "$target"
}

path_candidates() {
  if [ -n "$SOURCE" ]; then
    printf '%s\n' "$SOURCE"
    return 0
  fi
  if has_tool idb_companion; then
    real_path "$(command -v idb_companion)"
  fi
  printf '%s\n' \
    /opt/homebrew/opt/idb-companion/bin/idb_companion \
    /usr/local/opt/idb-companion/bin/idb_companion \
    /opt/homebrew/bin/idb_companion \
    /usr/local/bin/idb_companion
  # Xcode build outputs of a facebook/idb checkout.
  for product in "$PROJECT_DIR"/build/Build/Products/*/idb_companion \
    "$PROJECT_DIR"/idb/build/Build/Products/*/idb_companion; do
    [ -f "$product" ] && printf '%s\n' "$product"
  done
  return 0
}

# A directory source is either the binary's own path or a prefix/bin layout.
resolve_binary() {
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    binary=""
    if [ -d "$candidate" ]; then
      for inner in "$candidate/bin/idb_companion" "$candidate/idb_companion"; do
        if [ -f "$inner" ]; then
          binary="$inner"
          break
        fi
      done
      [ -n "$binary" ] || continue
    elif [ -f "$candidate" ]; then
      binary="$candidate"
    else
      continue
    fi
    resolved="$(real_path "$binary")" || continue
    [ -n "$resolved" ] || continue
    printf '%s\n' "$resolved"
    return 0
  done < <(path_candidates)
  return 1
}

# The framework walk must stay inside the companion's own bundle or Cellar keg.
# It must never reach a package-manager prefix root, where every app's frameworks
# are collected and none of them belong to this companion.
is_protected_prefix_root() {
  case "$1" in
    / | /usr | /usr/local | /opt | /opt/homebrew | /System | /Library | /Applications)
      return 0
      ;;
  esac
  return 1
}

is_system_frameworks_dir() {
  case "$1" in
    /Frameworks | /usr/Frameworks | /usr/local/Frameworks | /opt/Frameworks | \
      /opt/homebrew/Frameworks | /System/Frameworks | /Library/Frameworks)
      return 0
      ;;
  esac
  return 1
}

# idb_companion links its frameworks relative to the keg, the Xcode build
# output, or the repository root, so search the binary's own directory chain.
resolve_frameworks_dir() {
  binary_path="$1"
  dir="$(dirname "$binary_path")"
  depth=0
  while [ "$depth" -le "$MAX_PARENT_DEPTH" ]; do
    if is_protected_prefix_root "$dir"; then
      break
    fi
    for candidate in "$dir/Frameworks" "$dir/libexec/Frameworks"; do
      if is_system_frameworks_dir "$candidate"; then
        continue
      fi
      if [ -d "$candidate" ]; then
        (CDPATH= cd -- "$candidate" && pwd -P)
        return 0
      fi
    done
    parent="$(dirname "$dir")"
    [ "$parent" != "$dir" ] || break
    dir="$parent"
    depth=$((depth + 1))
  done
  return 1
}

BINARY="$(resolve_binary)" ||
  fail "idb_companion not found; pass --source with a binary, Homebrew prefix, or Xcode build output"

case "$DEST" in
  "" | /) fail "--dest must name a directory below the filesystem root" ;;
esac

case "$BINARY" in
  /*) ;;
  *)
    BINARY="$(CDPATH= cd -- "$(dirname "$BINARY")" && pwd -P)/$(basename "$BINARY")"
    ;;
esac

FRAMEWORKS_DIR=""
if FRAMEWORKS_DIR="$(resolve_frameworks_dir "$BINARY")"; then
  :
else
  warn "no Frameworks directory found next to $BINARY; the companion may be statically linked"
fi

DEST_HELPERS_DIR="$DEST/Helpers"
DEST_FRAMEWORKS_DIR="$DEST/Frameworks"
DEST_BINARY="$DEST_HELPERS_DIR/idb_companion"
mkdir -p "$DEST_HELPERS_DIR"
rm -rf "$DEST_FRAMEWORKS_DIR"
mkdir -p "$DEST_FRAMEWORKS_DIR"

rm -f "$DEST_BINARY"
cp -p "$BINARY" "$DEST_BINARY"
chmod 0755 "$DEST_BINARY"

if [ -n "$FRAMEWORKS_DIR" ]; then
  framework_count=0
  for framework in "$FRAMEWORKS_DIR"/*.framework; do
    [ -d "$framework" ] || continue
    # -R copies each framework's version symlinks as symlinks, not as copies.
    cp -R "$framework" "$DEST_FRAMEWORKS_DIR/"
    framework_count=$((framework_count + 1))
  done
  if [ "$framework_count" -eq 0 ]; then
    warn "no .framework bundles found in $FRAMEWORKS_DIR"
  fi
  for resource in "$FRAMEWORKS_DIR"/SimulatorFrameworkBridge* \
    "$(dirname "$FRAMEWORKS_DIR")"/SimulatorFrameworkBridge*; do
    [ -e "$resource" ] || continue
    rm -rf "$DEST_FRAMEWORKS_DIR/$(basename "$resource")"
    cp -R "$resource" "$DEST_FRAMEWORKS_DIR/"
  done
fi

LICENSE_SOURCE="$PROJECT_DIR/apple/snapshot-bridge/LICENSE.idb"
if [ -f "$LICENSE_SOURCE" ]; then
  cp -p "$LICENSE_SOURCE" "$DEST/LICENSE-facebook-idb.txt"
else
  warn "MIT attribution not found at $LICENSE_SOURCE"
fi

# From Contents/Helpers, ../Frameworks is Contents/Frameworks, which is exactly
# where an app bundle keeps its frameworks.
RPATH="@executable_path/../Frameworks"
RPATH_ADDED=0
if has_tool otool && has_tool install_name_tool; then
  if otool -l "$DEST_BINARY" |
    grep -A2 'cmd LC_RPATH' |
    grep -Fq "$RPATH"; then
    log "rpath $RPATH already present"
  else
    install_name_tool -add_rpath "$RPATH" "$DEST_BINARY"
    RPATH_ADDED=1
    log "added rpath $RPATH"
  fi
else
  warn "otool/install_name_tool not found; set $RPATH on the binary on a macOS host"
fi

# install_name_tool invalidates the Mach-O signature. On Apple Silicon an unsigned or stale
# signature is rejected outright, so re-sign ad-hoc unless the caller signs with an identity below.
if [ "$RPATH_ADDED" -eq 1 ] && [ -z "$SIGN_IDENTITY" ]; then
  if has_tool codesign; then
    codesign --force --sign - "$DEST_BINARY"
    log "re-signed the rpath-modified binary ad-hoc"
  else
    warn "codesign not found; re-sign $DEST_BINARY ad-hoc on a macOS host"
  fi
fi

is_macho_file() {
  if has_tool file; then
    file -b "$1" 2>/dev/null | grep -q 'Mach-O'
    return $?
  fi
  if has_tool otool; then
    otool -hv "$1" >/dev/null 2>&1
    return $?
  fi
  return 1
}

# Every nested Mach-O is signed deepest-first, then its enclosing bundle, then
# the companion itself: codesign rejects a bundle whose nested code is unsigned.
sign_nested_machos() {
  [ -d "$DEST_FRAMEWORKS_DIR" ] || return 0
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    is_macho_file "$candidate" || continue
    codesign "${SIGN_FLAGS[@]}" "$candidate"
  done < <(
    find "$DEST_FRAMEWORKS_DIR" -type f -print 2>/dev/null |
      awk '{ print length($0) "\t" $0 }' |
      sort -rn |
      cut -f2-
  )
}

if [ -n "$SIGN_IDENTITY" ]; then
  has_tool codesign || fail "codesign not found; run --sign on a macOS host with Xcode installed"
  # codesign rewrites each Mach-O in place, and cp -p keeps the source mode.
  chmod -R u+w "$DEST_FRAMEWORKS_DIR" "$DEST_BINARY"
  # An ad-hoc identity rejects --timestamp and --options runtime; only a real identity takes them.
  SIGN_FLAGS=(--force --sign "$SIGN_IDENTITY")
  if [ "$SIGN_IDENTITY" != "-" ]; then
    SIGN_FLAGS+=(--options runtime --timestamp)
  fi
  # Entitlements belong to the executable under Contents/Helpers, not to a shared library.
  MAIN_SIGN_FLAGS=("${SIGN_FLAGS[@]}")
  if [ -n "$ENTITLEMENTS" ]; then
    MAIN_SIGN_FLAGS+=(--entitlements "$ENTITLEMENTS")
  fi

  sign_nested_machos
  for framework in "$DEST_FRAMEWORKS_DIR"/*.framework; do
    [ -d "$framework" ] || continue
    codesign "${SIGN_FLAGS[@]}" "$framework"
  done
  for bridge in "$DEST_FRAMEWORKS_DIR"/SimulatorFrameworkBridge*; do
    [ -e "$bridge" ] || continue
    case "$bridge" in
      *.framework) continue ;;
    esac
    if [ -d "$bridge" ]; then
      codesign "${SIGN_FLAGS[@]}" "$bridge"
    fi
  done
  codesign "${MAIN_SIGN_FLAGS[@]}" "$DEST_BINARY"
  log "signed nested code, frameworks, and Helpers/idb_companion with $SIGN_IDENTITY"
fi

if [ "$(uname -s)" = "Darwin" ]; then
  if has_tool lipo; then
    log "architectures: $(lipo -archs "$DEST_BINARY")"
  else
    warn "lipo not found; skip the architecture report"
  fi
  if [ -n "$SIGN_IDENTITY" ] && has_tool codesign; then
    codesign --verify --deep --strict "$DEST_BINARY" ||
      fail "codesign verification failed for $DEST_BINARY"
    for framework in "$DEST_FRAMEWORKS_DIR"/*.framework; do
      [ -d "$framework" ] || continue
      codesign --verify --deep --strict "$framework" ||
        fail "codesign verification failed for $framework"
    done
    log "codesign --verify --deep --strict succeeded"
  fi
  if ! "$DEST_BINARY" --version >/dev/null 2>&1; then
    fail "the bundled idb_companion does not run; check that its frameworks were copied"
  fi
  log "smoke check: idb_companion --version succeeded"
else
  warn "not running on macOS; skipped lipo, codesign verification, and the --version smoke check"
fi

log ""
log "Bundled idb_companion:"
log "  binary:     $DEST_BINARY"
log "  frameworks: $DEST_FRAMEWORKS_DIR"
log "  license:    $DEST/LICENSE-facebook-idb.txt"
log ""
log "App bundle wiring:"
log "  Copy $DEST/Helpers and $DEST/Frameworks into MyApp.app/Contents, so the"
log "  companion lands at MyApp.app/Contents/Helpers/idb_companion with its"
log "  frameworks at MyApp.app/Contents/Frameworks."
log "  The binary already points at @executable_path/../Frameworks."
log "  Start the sidecar with AGENT_DEVICE_IDB_COMPANION_BIN set to"
log "  MyApp.app/Contents/Helpers/idb_companion."
log ""
log "Bun single-file wiring:"
log "  A bun build --compile executable cannot read a sibling resource from"
log "  memory. Copy the whole $DEST directory (keeping Helpers/ and Frameworks/"
log "  together so @executable_path/../Frameworks resolves) to <executable-dir>/idb,"
log "  or set AGENT_DEVICE_IDB_COMPANION_BIN=<bundle-dir>/Helpers/idb_companion."
log "  Discovery checks <executable-dir>/idb/Helpers/idb_companion and"
log "  <project-root>/vendor/idb/Helpers/idb_companion automatically."
