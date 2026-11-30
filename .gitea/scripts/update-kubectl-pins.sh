#!/usr/bin/env bash
# Sync the kubectl pins in .gitea/tool-versions.env in one deterministic change.
#
# Renovate only bumps KUBECTL_VERSION (kubernetes/kubernetes releases carry no
# kubectl binary attachment for the github-release-attachments datasource to
# digest). After it does — or to bump all five values at once — run:
#
#   .gitea/scripts/update-kubectl-pins.sh [VERSION]
#
# With no VERSION, the script uses the KUBECTL_VERSION already in the file
# (the "complete a Renovate bump" flow). With a VERSION argument (stable
# `X.Y.Z`), it also moves KUBECTL_VERSION to that version first. Either way it
# fetches BOTH published checksums for the exact selected version from
# https://dl.k8s.io before changing any pin:
#
#   https://dl.k8s.io/release/v<VERSION>/bin/linux/{amd64,arm64}/kubectl.sha256
#
# and then updates KUBECTL_AMD64_TAG / KUBECTL_SHA256_AMD64 /
# KUBECTL_ARM64_TAG / KUBECTL_SHA256_ARM64 atomically. A missing or malformed
# checksum (or a partially fetchable pair) leaves the file unchanged and fails
# clearly. The Dockerfile keeps verifying the downloaded binaries fail-closed
# with `sha256sum -c` against these reviewed pins; nothing is trusted
# dynamically at image-build time.
#
# Options:
#   --file PATH        tool-versions.env to update (default: repo .gitea/tool-versions.env)
#   --base-url URL      release CDN base (default: https://dl.k8s.io/release).
#                      KUBECTL_RELEASE_BASE_URL env overrides the default too;
#                      tests point it at a file:// fixture tree.
#   -h, --help         print this help.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
file="${repo_root}/.gitea/tool-versions.env"
base_url="${KUBECTL_RELEASE_BASE_URL:-https://dl.k8s.io/release}"
version_arg=""

usage() {
  cat <<'EOF'
usage: update-kubectl-pins.sh [--file PATH] [--base-url URL] [VERSION]

Sync kubectl tags + SHA-256 pins to the exact KUBECTL_VERSION (or VERSION).
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --file)
      [ "$#" -ge 2 ] || { echo "update-kubectl-pins: --file needs a path" >&2; exit 2; }
      file="$2"
      shift 2
      ;;
    --file=*)
      file="${1#--file=}"
      shift
      ;;
    --base-url)
      [ "$#" -ge 2 ] || { echo "update-kubectl-pins: --base-url needs a URL" >&2; exit 2; }
      base_url="$2"
      shift 2
      ;;
    --base-url=*)
      base_url="${1#--base-url=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "update-kubectl-pins: unknown option $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -n "${version_arg}" ]; then
        echo "update-kubectl-pins: only one VERSION argument is allowed" >&2
        exit 2
      fi
      version_arg="$1"
      shift
      ;;
  esac
done

if [ "$#" -gt 0 ]; then
  echo "update-kubectl-pins: only one VERSION argument is allowed" >&2
  exit 2
fi

if [ ! -f "${file}" ]; then
  echo "update-kubectl-pins: file not found: ${file}" >&2
  exit 2
fi

current_version="$(grep -E '^KUBECTL_VERSION=' "${file}" | head -n 1 | cut -d= -f2-)"
if [ -z "${current_version}" ]; then
  echo "update-kubectl-pins: KUBECTL_VERSION not found in ${file}" >&2
  exit 1
fi

version="${version_arg:-${current_version}}"
if ! printf '%s' "${version}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "update-kubectl-pins: version '${version}' is not stable X.Y.Z" >&2
  exit 2
fi

for name in KUBECTL_AMD64_TAG KUBECTL_SHA256_AMD64 KUBECTL_ARM64_TAG KUBECTL_SHA256_ARM64; do
  if ! grep -Eq "^${name}=" "${file}"; then
    echo "update-kubectl-pins: ${name} not found in ${file}" >&2
    exit 1
  fi
done

fetch_sha() {
  local arch="$1"
  local url="${base_url}/v${version}/bin/linux/${arch}/kubectl.sha256"
  local body=""
  if ! body="$(curl -fsSL --retry 3 --retry-delay 1 --retry-all-errors "${url}")"; then
    echo "update-kubectl-pins: failed to fetch ${arch} checksum from ${url}" >&2
    return 1
  fi
  # The published file holds "<sha256>  kubectl" (or a bare sha); take the
  # first whitespace-separated field and require 64 lowercase hex chars.
  local sha
  sha="$(printf '%s' "${body}" | awk '{print $1}')"
  if ! printf '%s' "${sha}" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "update-kubectl-pins: malformed ${arch} checksum from ${url}: '${sha}'" >&2
    return 1
  fi
  printf '%s' "${sha}"
}

# Fetch BOTH checksums before touching any pin: a missing/malformed half must
# not publish a half-updated file.
amd_sha=""
arm_sha=""
if ! amd_sha="$(fetch_sha amd64)"; then
  exit 1
fi
if ! arm_sha="$(fetch_sha arm64)"; then
  exit 1
fi

current_amd_tag="$(grep -E '^KUBECTL_AMD64_TAG=' "${file}" | head -n 1 | cut -d= -f2-)"
current_amd_sha="$(grep -E '^KUBECTL_SHA256_AMD64=' "${file}" | head -n 1 | cut -d= -f2-)"
current_arm_tag="$(grep -E '^KUBECTL_ARM64_TAG=' "${file}" | head -n 1 | cut -d= -f2-)"
current_arm_sha="$(grep -E '^KUBECTL_SHA256_ARM64=' "${file}" | head -n 1 | cut -d= -f2-)"
expected_tag="v${version}"

if [ "${current_version}" = "${version}" ] \
  && [ "${current_amd_tag}" = "${expected_tag}" ] \
  && [ "${current_amd_sha}" = "${amd_sha}" ] \
  && [ "${current_arm_tag}" = "${expected_tag}" ] \
  && [ "${current_arm_sha}" = "${arm_sha}" ]; then
  echo "update-kubectl-pins: ${file} already in sync with kubectl ${version}"
  exit 0
fi

tmp="$(mktemp "$(dirname "${file}")/.tool-versions.XXXXXX")"
trap 'rm -f "${tmp}"' EXIT
awk -v version="${version}" -v tag="${expected_tag}" -v amd="${amd_sha}" -v arm="${arm_sha}" '
  /^KUBECTL_VERSION=/ { print "KUBECTL_VERSION=" version; next }
  /^KUBECTL_AMD64_TAG=/ { print "KUBECTL_AMD64_TAG=" tag; next }
  /^KUBECTL_SHA256_AMD64=/ { print "KUBECTL_SHA256_AMD64=" amd; next }
  /^KUBECTL_ARM64_TAG=/ { print "KUBECTL_ARM64_TAG=" tag; next }
  /^KUBECTL_SHA256_ARM64=/ { print "KUBECTL_SHA256_ARM64=" arm; next }
  { print }
' "${file}" > "${tmp}"

# Sanity: only the five kubectl lines may change; everything else is byte-identical.
if [ "$(grep -c -E '^KUBECTL_(VERSION|AMD64_TAG|SHA256_AMD64|ARM64_TAG|SHA256_ARM64)=' "${tmp}")" -ne 5 ]; then
  echo "update-kubectl-pins: refusing to write unexpected pin layout" >&2
  exit 1
fi

mv "${tmp}" "${file}"
trap - EXIT
echo "update-kubectl-pins: synced kubectl ${version} (tags ${expected_tag}) in ${file}"
