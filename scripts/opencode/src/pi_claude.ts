/**
 * Claude subscription inference for Pi (jumi#937, production wiring jumi#1144).
 *
 * Thin barrel over the split modules (file-size ratchet): constants,
 * failures, helper invocation, routing guard and session construction live
 * in `pi_claude_*.ts`. Existing `pi_claude.ts` import paths keep working.
 *
 * Pi owns history, tools, approvals and compaction. The unmodified,
 * operator-signed-in `claude -p` is inference only: it never runs tools.
 * Disabled by default: selecting the route needs an explicit
 * `JUMI_PI_ALLOWED_ROUTES` entry for {@link PI_CLAUDE_ROUTE_NAME}.
 * The credential is the operator's static subscription token
 * (`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`), read from the Job
 * parent env and passed to the helper explicitly. The token's isolation
 * from model tools depends on the Landlock shell domain, so an allowlisted
 * Claude route with `JUMI_ALLOW_UNSANDBOXED_REVIEWS=1` fails process start
 * (see `src/pi_env.ts`).
 */

// Expected CLI pin lives in `pi_claude_cli_pin.ts` so a CLI-only bump needs
// no hand edit here: re-export the helpers for the existing import paths.
export {
  isPiClaudeCliVersion,
  isPiClaudeCliVersionMatch,
  loadPiClaudeExpectedCliVersion,
  PI_CLAUDE_VERSION_ENV_NAME,
  parsePiClaudeCliVersionOutput,
  parsePiClaudeExpectedCliVersionFile,
  resolvePiClaudeExpectedCliVersion,
} from "./pi_claude_cli_pin.ts";
export {
  CLAUDE_SUBSCRIPTION_LIMIT_NAME,
  isPiClaudeModel,
  PI_CLAUDE_COMMAND,
  PI_CLAUDE_CREDENTIAL_REF,
  PI_CLAUDE_EFFORT,
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_MODELS,
  PI_CLAUDE_OPUS_56_MODEL,
  PI_CLAUDE_PAYER,
  PI_CLAUDE_PINNED_PI,
  PI_CLAUDE_POOL,
  PI_CLAUDE_PROFILE,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_ROUTE_NAME,
  PI_CLAUDE_TOKEN_ENV,
  PI_CLAUDE_TOKEN_REDACTED,
  piClaudeProfileDefinition,
} from "./pi_claude_constants.ts";
export {
  classifyPiClaudeError,
  hasPiClaudeUsage,
  PI_CLAUDE_OPERATOR_CHECKS,
  piClaudeUsageFromPayload,
} from "./pi_claude_failures.ts";
export {
  buildPiClaudeArgv,
  buildPiClaudeEnv,
  PI_CLAUDE_ALLOWED_ENV_NAMES,
  parsePiClaudeEffort,
  piClaudeMissingTokenMessage,
  redactPiClaudeText,
  resolvePiClaudeToken,
} from "./pi_claude_invocation.ts";
export {
  assertPiClaudeRequest,
  selectPiClaudeRoute,
  withPiClaudeTransport,
} from "./pi_claude_routing.ts";
export { createPiClaudeSessionDeps } from "./pi_claude_session.ts";
