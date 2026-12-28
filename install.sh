#!/usr/bin/env bash
set -euo pipefail

REPO="7heMech/cloudpanel-addons"
CLI_TARGET="/usr/local/bin/clp-addons"
VERSION="latest"
SELECTED=""

if [[ -t 1 ]]; then
  DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; N=$'\033[0m'
else
  DIM=""; RED=""; GRN=""; YLW=""; N=""
fi

say()  { printf '%s\n' "$*"; }
step() { printf '%s›%s %s\n' "$DIM" "$N" "$*"; }
ok()   { printf '%s✓%s %s\n' "$GRN" "$N" "$*"; }
warn() { printf '%s!%s %s\n' "$YLW" "$N" "$*" >&2; }
die()  { printf '%s✗%s %s\n' "$RED" "$N" "$*" >&2; exit 1; }

usage() {
  cat <<USAGE
clp-addons installer

  --addons=a,b          also enable these addons (default: none)
  --version=vX.Y.Z      install a specific release (default: latest)
  --help
USAGE
}

for arg in "$@"; do
  case "$arg" in
    --addons=*)  SELECTED="${arg#*=}" ;;
    --version=*) VERSION="${arg#*=}" ;;
    --yes|-y)    ;;
    --help|-h)   usage; exit 0 ;;
    *)           die "unknown option: $arg" ;;
  esac
done

step "checking dependencies (root, CloudPanel)"
[[ $EUID -eq 0 ]] || die "run as root"
case "$(uname -m)" in
  x86_64)        ARTIFACT="clp-addons-linux-x64" ;;
  aarch64|arm64) ARTIFACT="clp-addons-linux-arm64" ;;
  *)             die "unsupported architecture $(uname -m); releases are built for x86_64 and aarch64" ;;
esac
for command_name in curl gzip sha256sum systemctl; do
  command -v "$command_name" >/dev/null || die "required command not found: $command_name"
done
command -v clpctl >/dev/null || die "clpctl not found; this installer expects a CloudPanel host"
ok "dependencies available"

IFS=',' read -r -a ADDON_LIST <<< "$SELECTED"

# GitHub first, so its download counts stay whole; clp.7he.dev only when GitHub
# cannot answer, as from an IPv6-only server, since github.com has no IPv6.
# "latest" is the newest release that is not a prerelease, on both. A
# prerelease tag carries a hyphen, so --version refuses one too.
FALLBACK="https://clp.7he.dev/releases"
if [[ $VERSION == "latest" ]]; then
  BASE="https://github.com/${REPO}/releases/latest/download"
else
  [[ $VERSION =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "not a stable release tag: $VERSION"
  BASE="https://github.com/${REPO}/releases/download/${VERSION}"
fi

TMP=$(mktemp -d)
cleanup() { rm -rf "$TMP" "${CLI_TARGET}.new"; }
trap cleanup EXIT

sum_of() { awk -v f="$1" '$2 == f || $2 == "*" f { print $1; exit }' "${TMP}/SHA256SUMS"; }
check_sum() {
  local expected
  expected=$(sum_of "$1")
  [[ -n $expected ]] || { warn "SHA256SUMS does not list $1"; return 1; }
  [[ $(sha256sum "${TMP}/$1" | awk '{print $1}') == "$expected" ]] || { warn "checksum mismatch for $1"; return 1; }
}

# The checksum catches a broken download. Provenance protects updates, which
# the installed binary verifies; it cannot protect this one, because a
# substituted binary would come with a substituted install.sh.
# Returns 1 when the source could not answer (unreachable, 403, 429, 5xx, a bad
# download), and 2 when it answered with something else, such as a 404.
# Takes the gzipped binary, under half the size, when the release lists one.
fetch_from() {
  local base=$1 packed="${ARTIFACT}.gz"
  # A stalled source gives up after a minute below 1 KB/s.
  local limits=(--connect-timeout 20 --speed-limit 1024 --speed-time 60)
  local file rc code quiet
  for file in SHA256SUMS binary; do
    if [[ $file == binary ]]; then
      file=$ARTIFACT
      [[ -z $(sum_of "$packed") ]] || file=$packed
    fi
    quiet=(--progress-bar)
    [[ $file != SHA256SUMS ]] || quiet=(-s)
    rc=0
    code=$(curl -fSL "${limits[@]}" "${quiet[@]}" -w '%{http_code}' -o "${TMP}/${file}" "${base}/${file}") || rc=$?
    (( rc == 0 )) && continue
    [[ $rc == 22 && $code != 403 && $code != 429 && $code != 5* ]] && return 2
    return 1
  done
  if [[ $file == "$packed" ]]; then
    check_sum "$packed" || return 1
    gzip -dc "${TMP}/${packed}" > "${TMP}/${ARTIFACT}" || { warn "could not unpack ${packed}"; return 1; }
    rm -f "${TMP}/${packed}"
  fi
  check_sum "$ARTIFACT"
}

step "downloading clp-addons ${VERSION}"
status=0
fetch_from "$BASE" || status=$?
[[ $status != 2 ]] || die "download failed: GitHub has no release ${VERSION}"
if (( status )); then
  warn "GitHub did not answer; downloading from clp.7he.dev"
  tag=$VERSION
  if [[ $tag == "latest" ]]; then
    tag=$(curl -fsS --max-time 20 "${FALLBACK}/latest" || true)
    [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "neither GitHub nor clp.7he.dev named the latest release"
  fi
  fetch_from "${FALLBACK}/${tag}" || die "download failed from GitHub and clp.7he.dev"
fi
ok "checksum verified"

# Beside its target, since /tmp can be mounted noexec.
STAGED="${CLI_TARGET}.new"
install -o root -g root -m 0755 "${TMP}/${ARTIFACT}" "$STAGED"
# Another version over the installed one is an update. A binary that does not say
# its version is broken, and replacing it is what the installer is for.
if [[ -x $CLI_TARGET ]]; then
  current=$("$CLI_TARGET" --version 2>/dev/null || true)
  target=$("$STAGED" --version 2>/dev/null || true)
  if [[ $current =~ ^v?[0-9]+\.[0-9]+\.[0-9]+ && -n $target && ${current#v} != "${target#v}" ]]; then
    # An older release cannot read all that a newer one saved.
    # sort -V puts a tilde before the end of the line, so 2.2.0-rc.1 comes before 2.2.0.
    if [[ $(printf '%s\n' "${current#v}" "${target#v}" | tr - '~' | sort -V | tail -1) == "$(tr - '~' <<< "${current#v}")" ]]; then
      die "clp-addons ${current#v} is installed and newer than ${target#v}; to go back, run clp-addons update --version=v${target#v}"
    fi
    # The binary names the oldest CloudPanel it can be updated to on. A version
    # counts only once dpkg has finished installing it, as in clp-addons update.
    if [[ $("$STAGED" --help 2>/dev/null || true) =~ $'\n''CloudPanel: '([0-9.]+) ]]; then
      minimum=${BASH_REMATCH[1]}
      panel=$(dpkg-query -W -f='${Version}\t${db:Status-Abbrev}' cloudpanel 2>/dev/null || true)
      if [[ $panel == *$'\t'?'i ' ]]; then
        panel=${panel%%$'\t'*}
        panel=${panel#*:}
        panel=${panel%%[-+~]*}
        if [[ $panel =~ ^[0-9]+(\.[0-9]+)*$ && $panel != "$minimum" ]] \
          && [[ $(printf '%s\n' "$panel" "$minimum" | sort -V | head -1) == "$panel" ]]; then
          die "clp-addons ${target#v} needs CloudPanel ${minimum} or newer, and this server runs ${panel}; nothing was changed. Update CloudPanel with clp-update, then try again"
        fi
      fi
    fi
  fi
fi
# The binary names the addons its release has, so a mistyped one stops here,
# with nothing installed yet.
if (( ${#ADDON_LIST[@]} )) && [[ $("$STAGED" --help 2>/dev/null || true) =~ $'\n''Addons: '([a-z0-9, -]+) ]]; then
  known=${BASH_REMATCH[1]}
  for addon in "${ADDON_LIST[@]}"; do
    [[ $addon =~ ^[a-z0-9-]+$ && " ${known//,/} " == *" $addon "* ]] || die "unknown addon '$addon'; nothing was installed. Available: $known"
  done
fi
mv -f "$STAGED" "$CLI_TARGET"
"$CLI_TARGET" install "${ADDON_LIST[@]}" --local="$TMP"
