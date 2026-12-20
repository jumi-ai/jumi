#!/usr/bin/env bash
# Build jumi-worker with Buildah on GARM (ubuntu-latest).
# Env: BUN_VERSION, OPENCODE_VERSION, CLAUDE_VERSION required.
#      PUSH_IMAGE=true enables registry push (needs REGISTRY + CONTAINER_REGISTRY_*).
# Isolation defaults: BUILDAH_ISOLATION=chroot, STORAGE_DRIVER=vfs (no --layers).
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <image-tag> [image-tag...]" >&2
  exit 2
fi

: "${BUN_VERSION:?BUN_VERSION is required}"
: "${OPENCODE_VERSION:?OPENCODE_VERSION is required}"
: "${CLAUDE_VERSION:?CLAUDE_VERSION is required}"
: "${HELM_VERSION:?HELM_VERSION is required}"
: "${CODEX_VERSION:?CODEX_VERSION is required}"
: "${CODEX_SHA256_AMD64:?CODEX_SHA256_AMD64 is required}"
: "${CODEX_SHA256_ARM64:?CODEX_SHA256_ARM64 is required}"
: "${YQ_VERSION:?YQ_VERSION is required}"
: "${YQ_SHA256_AMD64:?YQ_SHA256_AMD64 is required}"
: "${YQ_SHA256_ARM64:?YQ_SHA256_ARM64 is required}"
: "${UV_VERSION:?UV_VERSION is required}"
: "${UV_SHA256_AMD64:?UV_SHA256_AMD64 is required}"
: "${UV_SHA256_ARM64:?UV_SHA256_ARM64 is required}"
: "${ANDROID_CMDLINE_TOOLS_VERSION:?ANDROID_CMDLINE_TOOLS_VERSION is required}"
: "${ANDROID_CMDLINE_TOOLS_SHA256:?ANDROID_CMDLINE_TOOLS_SHA256 is required}"
: "${PROMTOOL_VERSION:?PROMTOOL_VERSION is required}"
: "${PROMTOOL_SHA256_AMD64:?PROMTOOL_SHA256_AMD64 is required}"
: "${PROMTOOL_SHA256_ARM64:?PROMTOOL_SHA256_ARM64 is required}"
: "${TOFU_VERSION:?TOFU_VERSION is required}"
: "${TOFU_SHA256_AMD64:?TOFU_SHA256_AMD64 is required}"
: "${TOFU_SHA256_ARM64:?TOFU_SHA256_ARM64 is required}"
: "${KUBECONFORM_VERSION:?KUBECONFORM_VERSION is required}"
: "${KUBECONFORM_SHA256_AMD64:?KUBECONFORM_SHA256_AMD64 is required}"
: "${KUBECONFORM_SHA256_ARM64:?KUBECONFORM_SHA256_ARM64 is required}"
: "${KUBECTL_VERSION:?KUBECTL_VERSION is required}"
: "${KUBECTL_SHA256_AMD64:?KUBECTL_SHA256_AMD64 is required}"
: "${KUBECTL_SHA256_ARM64:?KUBECTL_SHA256_ARM64 is required}"
: "${NODE_VERSION:?NODE_VERSION is required}"
: "${NODE_SHA256_AMD64:?NODE_SHA256_AMD64 is required}"
: "${NODE_SHA256_ARM64:?NODE_SHA256_ARM64 is required}"
: "${TEMURIN_TAG:?TEMURIN_TAG is required}"
: "${TEMURIN_25_TAG:?TEMURIN_25_TAG is required}"

primary_tag="$1"
shift
extra_tags=("$@")

VERSION="${VERSION:-dev}"
REVISION="${REVISION:-${COMMIT_SHA:-unknown}}"

export BUILDAH_ISOLATION="${BUILDAH_ISOLATION:-chroot}"
export STORAGE_DRIVER="${STORAGE_DRIVER:-vfs}"

if ! command -v buildah >/dev/null 2>&1; then
  echo "buildah not found on PATH (expected on garm-act-runner / ubuntu-latest)" >&2
  exit 1
fi

buildah --version
buildah info

# No --layers: vfs full-copies the tree per layer and can fill ephemeral runner disk.
# Multi-tag via repeated -t; push is gated separately.
tag_args=(-t "${primary_tag}")
for tag in "${extra_tags[@]}"; do
  tag_args+=(-t "${tag}")
done

buildah bud \
  --format docker \
  --target worker \
  "${tag_args[@]}" \
  --build-arg "BUN_VERSION=${BUN_VERSION}" \
      --build-arg "OPENCODE_VERSION=${OPENCODE_VERSION}" \
      --build-arg "CLAUDE_VERSION=${CLAUDE_VERSION}" \
      --build-arg "HELM_VERSION=${HELM_VERSION}" \
      --build-arg "CODEX_VERSION=${CODEX_VERSION}" \
      --build-arg "CODEX_SHA256_AMD64=${CODEX_SHA256_AMD64}" \
      --build-arg "CODEX_SHA256_ARM64=${CODEX_SHA256_ARM64}" \
      --build-arg "YQ_VERSION=${YQ_VERSION}" \
      --build-arg "YQ_SHA256_AMD64=${YQ_SHA256_AMD64}" \
      --build-arg "YQ_SHA256_ARM64=${YQ_SHA256_ARM64}" \
      --build-arg "UV_VERSION=${UV_VERSION}" \
      --build-arg "UV_SHA256_AMD64=${UV_SHA256_AMD64}" \
      --build-arg "UV_SHA256_ARM64=${UV_SHA256_ARM64}" \
      --build-arg "ANDROID_CMDLINE_TOOLS_VERSION=${ANDROID_CMDLINE_TOOLS_VERSION}" \
      --build-arg "ANDROID_CMDLINE_TOOLS_SHA256=${ANDROID_CMDLINE_TOOLS_SHA256}" \
      --build-arg "PROMTOOL_VERSION=${PROMTOOL_VERSION}" \
      --build-arg "PROMTOOL_SHA256_AMD64=${PROMTOOL_SHA256_AMD64}" \
      --build-arg "PROMTOOL_SHA256_ARM64=${PROMTOOL_SHA256_ARM64}" \
      --build-arg "TOFU_VERSION=${TOFU_VERSION}" \
      --build-arg "TOFU_SHA256_AMD64=${TOFU_SHA256_AMD64}" \
      --build-arg "TOFU_SHA256_ARM64=${TOFU_SHA256_ARM64}" \
      --build-arg "KUBECONFORM_VERSION=${KUBECONFORM_VERSION}" \
      --build-arg "KUBECONFORM_SHA256_AMD64=${KUBECONFORM_SHA256_AMD64}" \
      --build-arg "KUBECONFORM_SHA256_ARM64=${KUBECONFORM_SHA256_ARM64}" \
      --build-arg "KUBECTL_VERSION=${KUBECTL_VERSION}" \
      --build-arg "KUBECTL_SHA256_AMD64=${KUBECTL_SHA256_AMD64}" \
      --build-arg "KUBECTL_SHA256_ARM64=${KUBECTL_SHA256_ARM64}" \
      --build-arg "NODE_VERSION=${NODE_VERSION}" \
      --build-arg "NODE_SHA256_AMD64=${NODE_SHA256_AMD64}" \
      --build-arg "NODE_SHA256_ARM64=${NODE_SHA256_ARM64}" \
      --build-arg "TEMURIN_TAG=${TEMURIN_TAG}" \
      --build-arg "TEMURIN_25_TAG=${TEMURIN_25_TAG}" \
      --build-arg "VERSION=${VERSION}" \
      --build-arg "REVISION=${REVISION}" \
      -f Dockerfile \
      .

verify_rootless_user() {
  local actual_user
  # Prefer config.user; fall back to OCIv1 User field shapes.
  actual_user="$(
    buildah inspect --type image --format '{{.Docker.Config.User}}' "${primary_tag}" 2>/dev/null \
      || true
  )"
  if [ -z "${actual_user}" ] || [ "${actual_user}" = "<no value>" ]; then
    actual_user="$(
      buildah inspect --type image --format '{{.OCIv1.Config.User}}' "${primary_tag}" 2>/dev/null \
        || true
    )"
  fi
  if [ "${actual_user}" != "10001:10001" ]; then
    echo "Expected image user 10001:10001, got ${actual_user:-<empty>}" >&2
    exit 1
  fi
  echo "Verified image user: ${actual_user}"
}

verify_rootless_user

verify_worker_jdk() {
  local ctr java_home java_version
  ctr="$(buildah from "${primary_tag}")"
  if ! java_home="$(buildah run "${ctr}" -- printenv JAVA_HOME)"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "JAVA_HOME missing in worker image" >&2
    exit 1
  fi
  if [ "${java_home}" != "/opt/java/openjdk" ]; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "Expected JAVA_HOME=/opt/java/openjdk, got ${java_home:-<empty>}" >&2
    exit 1
  fi
  if ! java_version="$(buildah run "${ctr}" -- java -version 2>&1)"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "java missing in worker image" >&2
    exit 1
  fi
  if ! printf '%s\n' "${java_version}" | grep -E 'version "21(\.|$)' >/dev/null; then
    printf '%s\n' "${java_version}" >&2
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker image java is not JDK 21" >&2
    exit 1
  fi
  if ! printf '%s\n' "${java_version}" | grep -F Temurin >/dev/null; then
    printf '%s\n' "${java_version}" >&2
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker image java is not Temurin" >&2
    exit 1
  fi
  echo "Verified worker JDK: ${java_home}"
  printf '%s\n' "${java_version}"
  local java25_version
  if ! java25_version="$(buildah run "${ctr}" -- /opt/java/temurin-25/bin/java -version 2>&1)"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "java25 missing in worker image" >&2
    exit 1
  fi
  if ! printf '%s\n' "${java25_version}" | grep -E 'version "25(\.|$)' >/dev/null; then
    printf '%s\n' "${java25_version}" >&2
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker image java25 is not JDK 25" >&2
    exit 1
  fi
  if ! printf '%s\n' "${java25_version}" | grep -F Temurin >/dev/null; then
    printf '%s\n' "${java25_version}" >&2
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker image java25 is not Temurin" >&2
    exit 1
  fi
  echo "Verified worker JDK 25"
  printf '%s\n' "${java25_version}"
  buildah rm "${ctr}" >/dev/null
}

verify_worker_android() {
  local ctr android_home android_root
  ctr="$(buildah from "${primary_tag}")"
  if ! android_home="$(buildah run "${ctr}" -- printenv ANDROID_HOME)"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "ANDROID_HOME missing in worker image" >&2
    exit 1
  fi
  if [ "${android_home}" != "/opt/android-sdk" ]; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "Expected ANDROID_HOME=/opt/android-sdk, got ${android_home:-<empty>}" >&2
    exit 1
  fi
  if ! android_root="$(buildah run "${ctr}" -- printenv ANDROID_SDK_ROOT)"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "ANDROID_SDK_ROOT missing in worker image" >&2
    exit 1
  fi
  if [ "${android_root}" != "/opt/android-sdk" ]; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "Expected ANDROID_SDK_ROOT=/opt/android-sdk, got ${android_root:-<empty>}" >&2
    exit 1
  fi
  for sdk_dir in platforms/android-37.0 build-tools/37.0.0 build-tools/36.0.0; do
    if ! buildah run "${ctr}" -- test -d "/opt/android-sdk/${sdk_dir}"; then
      buildah rm "${ctr}" >/dev/null 2>&1 || true
      echo "Android SDK dir missing in worker image: ${sdk_dir}" >&2
      exit 1
    fi
  done
  if ! buildah run "${ctr}" -- sh -c 'test -n "$(ls -A "$ANDROID_HOME/licenses")"'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "Android SDK licenses missing in worker image" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- sdkmanager --version; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "sdkmanager missing in worker image" >&2
    exit 1
  fi
  echo "Verified Android SDK: ${android_home}"
  buildah rm "${ctr}" >/dev/null
}

verify_worker_jdk

verify_worker_android

verify_worker_skills() {
  local ctr config_json
  ctr="$(buildah from "${primary_tag}")"
  if ! buildah run "${ctr}" -- test -f /app/review-skills/gitea-pull-review/SKILL.md; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "gitea-pull-review skill missing in worker image" >&2
    exit 1
  fi
  if ! config_json="$(
    buildah run \
      --env OPENCODE_DISABLE_PROJECT_CONFIG=1 \
      --env OPENCODE_DISABLE_DEFAULT_PLUGINS=1 \
      "${ctr}" -- \
      timeout 120 sh -c 'cd /work && git init -q && opencode debug config'
  )"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker opencode debug config failed" >&2
    exit 1
  fi
  if ! printf '%s\n' "${config_json}" | grep -F '/app/review-skills' >/dev/null; then
    printf '%s\n' "${config_json}" >&2
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker opencode debug config did not load skills /app/review-skills" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- claude --version; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "claude missing in worker image" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- agy --version; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "agy missing in worker image" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- codex --version; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "codex missing in worker image" >&2
    exit 1
  fi
  for tool_cmd in 'curl --version' 'yq --version' 'uv --version' 'promtool --version' 'kubeconform -v' 'tofu version' 'kubectl version --client' 'ps --version' 'unzip -v' 'shellcheck --version' 'python3 --version' 'python --version' 'python3.13 --version' "python3 -c 'import sys; assert sys.version_info[:2] == (3, 13)'" "python -c 'import sys; assert sys.version_info[:2] == (3, 13)'" 'python3 -m pytest --version' "python3 -c 'import yaml, pytest'" 'UV_OFFLINE=1 uv run --no-project --python 3.13 python -V' 'node --version' 'npm --version' 'npx --version' 'bun --version'; do
    if ! buildah run "${ctr}" -- sh -c "${tool_cmd}"; then
      buildah rm "${ctr}" >/dev/null 2>&1 || true
      echo "worker CLI smoke failed: ${tool_cmd}" >&2
      exit 1
    fi
  done
  if ! buildah run "${ctr}" -- python3 -c 'import os, tarfile, tempfile; d=tempfile.mkdtemp(); s=os.path.join(d, "s.txt"); open(s, "w").write("x"); a=os.path.join(d, "a.tar"); t=tarfile.open(a, "w"); t.add(s, arcname="s.txt"); t.close(); o=tempfile.mkdtemp(); tarfile.open(a).extractall(o, filter="data")'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker CLI smoke failed: tarfile filter=data" >&2
    exit 1
  fi
  # Tracing hooks are bash (set -euo pipefail, [[ ]]); exercise the POST path under the new interpreter.
  if ! buildah run "${ctr}" -- bash -c 'HOME=$(mktemp -d); . /app/claude-plugins/claude-code-tracing/hooks/common.sh; echo {} > /tmp/jumi-post.json; _http_post_json http://127.0.0.1:9 /tmp/jumi-post.json || true'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker CLI smoke failed: tracing hook POST path" >&2
    exit 1
  fi
  node_version="$(buildah run "${ctr}" -- node --version)" || {
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "node missing in worker image" >&2
    exit 1
  }
  if [ "${node_version}" != "v${NODE_VERSION}" ]; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "node version ${node_version} does not match pinned v${NODE_VERSION}" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- sh -c 'test "$(node -p "process.versions.bun === undefined")" = "true"'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "node is the Bun shim, not real Node, in worker image" >&2
    exit 1
  fi
  if buildah run "${ctr}" -- sh -c 'command -v node | grep -q "/tmp/bun-node"'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "node resolves to the Bun shim in worker image" >&2
    exit 1
  fi
  # `--version` proves the binary is there, not that it still accepts the argv
  # `codexArgv()` spawns. These no-auth `--help` probes fail the image job
  # when a CODEX_VERSION bump renames or drops a flag the fresh spawn or the
  # `exec resume` extra turn depends on, instead of failing every Codex run in
  # production. `--help` can only prove flag presence: pre/post-`resume`
  # ordering (`--color` is not global, `-c` is) is pinned by unit tests in
  # test/codex.test.ts, which is why `--color` is asserted on `exec` only.
  if ! codex_exec_help="$(buildah run "${ctr}" -- codex exec --help)"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "codex exec --help failed in worker image" >&2
    exit 1
  fi
  for flag in --json --color --sandbox --skip-git-repo-check --dangerously-bypass-hook-trust --trust --model --config; do
    if ! printf '%s\n' "${codex_exec_help}" | grep -E -- "${flag}([ ,=]|$)" >/dev/null; then
      buildah rm "${ctr}" >/dev/null 2>&1 || true
      echo "codex exec --help is missing ${flag} the codex runner spawns with" >&2
      exit 1
    fi
  done
  if ! codex_resume_help="$(buildah run "${ctr}" -- codex exec resume --help)"; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "codex exec resume --help failed in worker image" >&2
    exit 1
  fi
  for flag in --json --skip-git-repo-check --dangerously-bypass-hook-trust --trust --model --config; do
    if ! printf '%s\n' "${codex_resume_help}" | grep -E -- "${flag}([ ,=]|$)" >/dev/null; then
      buildah rm "${ctr}" >/dev/null 2>&1 || true
      echo "codex exec resume --help is missing ${flag} the codex resume turn spawns with" >&2
      exit 1
    fi
  done
  # The worker holds the write-capable forge token. `--version` does not prove
  # the child is refused a fetch of that host.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 600 bun src/agy_webfetch_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "agy forge read_url deny probe failed against the installed agy binary" >&2
    exit 1
  fi
  # The pinned agy either honors per-spawn MCP servers or it does not. The
  # probe registers the production searxng server the way runAgy does and has
  # the installed binary read it back, so an AGY bump that drops MCP support
  # fails here instead of silently leaving agy without search.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 300 bun src/agy_mcp_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "agy MCP probe failed against the installed agy binary" >&2
    exit 1
  fi
  # Jumi loads a repository's `.codex` config on purpose. What keeps web search
  # off is that `-c` outranks it, and only the binary can prove that.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 300 bun src/codex_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "codex override probe failed against the installed codex binary" >&2
    exit 1
  fi
  # Job pods hold no refresh token: control publishes a token-only auth.json
  # with `refresh_token: ""`. Only the binary can prove it runs from that file
  # without refreshing, recovers from a rotated Secret volume after a 401, and
  # still reports refresh failures in the text the runner hops on.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 600 bun src/codex_token_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "codex token-only auth probe failed against the installed codex binary" >&2
    exit 1
  fi
  # `--version` only proves the binary is there. Run the argv `claudeArgv()`
  # emits against a loopback stub endpoint (nothing billed, no token in the
  # child env) so a flag this Claude release rejects — or silently ignores —
  # fails the image job instead of every Claude spawn in production.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 600 bun src/claude_flag_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "claude production flags rejected by the installed claude binary" >&2
    exit 1
  fi
  # Pi Claude subscription route (#937): inference only through the helper
  # while Pi owns tools. Same loopback probe as the reviewer image.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 600 bun src/pi_claude_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "pi-claude subscription probe failed against the installed components" >&2
    exit 1
  fi
  # The worker holds the same xAI grant and runs the 4h jobs, so it needs the
  # same proof: the child credential is sent as a bearer and never refreshed.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 600 bun src/xai_child_auth_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "xAI child credential is not usable by the installed opencode binary" >&2
    exit 1
  fi
  # Tier 0 eval (jumi#965): the worker role must advertise every jumi-worker
  # tool and drive a set_pr_body call into the parent store.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 600 bun src/opencode_worker_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "opencode worker probe failed against the installed opencode binary" >&2
    exit 1
  fi
  # OpenCode v2.6.0 raised the default subagent nesting depth and enabled
  # session create/prompt tools. Drive the installed binary with the shipped
  # configs so the review deny and the implement depth pin are enforced by the
  # binary, not a JSON shape check.
  if ! buildah run "${ctr}" -- \
    sh -c 'cd /app/scripts/opencode && timeout 600 bun src/agent_spawn_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "agent spawn boundary probe failed against the installed opencode binary" >&2
    exit 1
  fi
  # Offline Pi plus legacy regressions (#940): same probe as the reviewer
  # image (real Pi SDK sessions at in-container loopback, structured verdict
  # plus worker diff and fixture test, legacy dispatch without Pi credentials,
  # pi failure without rescue), as the image UID with a fresh HOME.
  if ! buildah run --user 10001:10001 --env HOME=/tmp/probe-home --env TMPDIR=/tmp "${ctr}" -- \
    sh -c 'mkdir -p /tmp/probe-home && cd /app/scripts/opencode && timeout 600 bun src/pi_offline_legacy_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "offline Pi/legacy probe failed against the installed components" >&2
    exit 1
  fi
  # Pi Go wire probe (#986): same wire probe as the reviewer image, proving
  # each worker intent's jumi_* set reaches the model over the Go wire format.
  if ! buildah run --user 10001:10001 --env HOME=/tmp/probe-home --env TMPDIR=/tmp "${ctr}" -- \
    sh -c 'mkdir -p /tmp/probe-home && cd /app/scripts/opencode && timeout 600 bun src/pi_go_wire_probe.ts'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "Pi Go wire probe failed against the installed components" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- test -f /app/installed-tools.txt; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "installed-tools manifest missing in worker image" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- sh -c 'grep -E "^java " /app/installed-tools.txt >/dev/null'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker installed-tools manifest must include java" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- sh -c 'grep -E "^java25 " /app/installed-tools.txt >/dev/null'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "worker installed-tools manifest must include java25" >&2
    exit 1
  fi
  if ! buildah run "${ctr}" -- sh -c 'set -eu; while IFS= read -r line; do [ -n "$line" ] || continue; tool=${line%% *}; command -v "$tool" >/dev/null 2>&1 || { echo "manifest tool missing from PATH: $tool ($line)" >&2; exit 1; }; done < /app/installed-tools.txt'; then
    buildah rm "${ctr}" >/dev/null 2>&1 || true
    echo "installed-tools manifest lists a tool missing from PATH in worker image" >&2
    exit 1
  fi
  echo "Verified gitea-pull-review skill, claude flags, agy forge read_url deny, opencode debug config, CLI smoke (curl/yq/uv/promtool/kubeconform/tofu/kubectl/ps/unzip/shellcheck/python3.13/pytest/yaml/tarfile-filter/offline-3.13/tracing-POST), installed-tools manifest with java, the xAI child credential, and the opencode worker probe"
  buildah rm "${ctr}" >/dev/null
}

verify_worker_skills

if [ "${PUSH_IMAGE:-false}" = "true" ]; then
  : "${REGISTRY:?REGISTRY is required when PUSH_IMAGE=true}"
  : "${CONTAINER_REGISTRY_USER:?CONTAINER_REGISTRY_USER is required when PUSH_IMAGE=true}"
  : "${CONTAINER_REGISTRY_PASS:?CONTAINER_REGISTRY_PASS is required when PUSH_IMAGE=true}"

  # Never put the password on argv (visible in /proc/*/cmdline).
  printf '%s\n' "${CONTAINER_REGISTRY_PASS}" | buildah login \
    -u "${CONTAINER_REGISTRY_USER}" \
    --password-stdin \
    "${REGISTRY}"

  all_tags=("${primary_tag}" "${extra_tags[@]}")
  for tag in "${all_tags[@]}"; do
    buildah push "${tag}" "docker://${tag}"
  done

  buildah logout "${REGISTRY}"
fi
