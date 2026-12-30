#!/usr/bin/env bash
set -euo pipefail
{ # Read whole before it runs, so a download cut short does nothing.

REPO="7heMech/cloudpanel-addons"
CLI_TARGET="/usr/local/bin/clp-addons"
VERSION="latest"
SELECTED=""

if [[ -t 1 ]]; then
  DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; N=$'\033[0m'
else
  DIM=""; RED=""; GRN=""; YLW=""; N=""
fi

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

# For when GitHub cannot answer, as from an IPv6-only server.
FALLBACK="https://clp.7he.dev/releases"
if [[ $VERSION == "latest" ]]; then
  BASE="https://github.com/${REPO}/releases/latest/download"
else
  [[ $VERSION =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "not a stable release tag: $VERSION"
  if installed=$("$CLI_TARGET" --version 2>/dev/null) && [[ -n $installed && v${installed#v} != "$VERSION" ]]; then
    die "clp-addons ${installed#v} is already installed; run clp-addons update --version=${VERSION}"
  fi
  BASE="https://github.com/${REPO}/releases/download/${VERSION}"
fi

# Not in /tmp, which can be mounted noexec.
TMP=$(mktemp -d "${CLI_TARGET}.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

sum_of() { grep -E "^[0-9a-f]{64} [ *]$1\$" "${TMP}/SHA256SUMS"; }
check_sum() { (cd "$TMP" && sum_of "$1" | sha256sum -c --status) || { warn "checksum mismatch for $1"; return 1; }; }

# Returns 1 when another source may do better, 2 when the answer is final, such as a 404.
fetch_from() {
  local base=$1 packed="${ARTIFACT}.gz"
  local limits=(--connect-timeout 20 --speed-limit 1024 --speed-time 60)
  local file rc code quiet
  for file in SHA256SUMS binary; do
    if [[ $file == binary ]]; then
      file=$ARTIFACT
      if sum_of "$packed" >/dev/null; then file=$packed; fi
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

# The binary checks the server, then puts itself in place.
chmod 0755 "${TMP}/${ARTIFACT}"
installed=$("$CLI_TARGET" --version 2>/dev/null) || installed=""
release=$("${TMP}/${ARTIFACT}" --version 2>/dev/null) || release=""
# An older release cannot read all that a newer one saved. dpkg sorts what follows a ~ first, as pre-releases are.
tilde="~"
if [[ -n $installed && -n $release ]] && dpkg --compare-versions "${installed/-/$tilde}" gt "${release/-/$tilde}"; then
  die "clp-addons ${installed} is installed, which is newer; to go back, run clp-addons update --version=v${release}"
fi
"${TMP}/${ARTIFACT}" install "${ADDON_LIST[@]}" --local="$TMP"
}
