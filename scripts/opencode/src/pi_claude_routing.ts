/**
 * Claude route selection and transport guard (split from `pi_claude.ts` for
 * the file-size ratchet).
 */

import { thinkingOffReasons } from "./claude_thinking.ts";
import {
  isPiClaudeModel,
  PI_CLAUDE_EFFORT,
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODELS,
  PI_CLAUDE_PAYER,
  PI_CLAUDE_POOL,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_ROUTE_NAME,
} from "./pi_claude_constants.ts";
import type { PiDataScope, PiProfileCatalog, PiResolvedRoute } from "./pi_profiles.ts";
import { PiRouteDeniedError, selectPiRoute } from "./pi_profiles.ts";

/**
 * Select the Claude route: shared allowlist + scope checks, then exact-shape
 * enforcement. Only `claude-code` with a full `claude-opus-5-5` or
 * `claude-opus-5-6` model at effort `high` on the subscription payer/pool
 * passes; anything else (alias, other model, lowered effort, API key billing,
 * Go payer/pool) is denied without substitution or metered fallback. The
 * deployment catalog may list scopes `["public"]` (default) or
 * `["public", "private"]` under the private-scope rule; a `private` request
 * needs the opt-in, otherwise it is refused before any helper spawn. `scope`
 * is required so a caller cannot drift private data into this route by
 * omission.
 */
export function selectPiClaudeRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope: PiDataScope }
): PiResolvedRoute {
  const route = selectPiRoute(name, catalog, allowlist, { scope: opts.scope });
  if (route.provider !== PI_CLAUDE_PROVIDER) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport needs provider ${PI_CLAUDE_PROVIDER}, got ${route.provider}`
    );
  }
  if (!isPiClaudeModel(route.model)) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport serves only ${PI_CLAUDE_MODELS.join(" or ")}, got ${route.model}`
    );
  }
  if ((route.effort ?? "").toLowerCase() !== PI_CLAUDE_EFFORT) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport needs reasoning effort ${PI_CLAUDE_EFFORT}, got ${route.effort ?? "(none)"}`
    );
  }
  if (route.payer !== PI_CLAUDE_PAYER) {
    throw new PiRouteDeniedError(route.name, `Claude transport bills ${PI_CLAUDE_PAYER}, got ${route.payer}`);
  }
  if (route.fundingPool !== PI_CLAUDE_POOL) {
    throw new PiRouteDeniedError(route.name, `Claude transport uses pool ${PI_CLAUDE_POOL}, got ${route.fundingPool}`);
  }
  if (route.endpoint.replace(/\/+$/, "") !== PI_CLAUDE_ENDPOINT.replace(/\/+$/, "")) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport serves only ${PI_CLAUDE_ENDPOINT}, got ${route.endpoint}`
    );
  }
  const scopes = [...route.scopes].sort();
  const publicOnly = scopes.length === 1 && scopes[0] === "public";
  const publicAndPrivate = scopes.length === 2 && scopes[0] === "private" && scopes[1] === "public";
  if (!publicOnly && !publicAndPrivate) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport serves public scope only, with an optional private opt-in, got scopes ${JSON.stringify(route.scopes)}`
    );
  }
  return route;
}

function effortOf(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value.trim() : undefined;
  if (value !== null && typeof value === "object") {
    const effort = (value as Record<string, unknown>)["effort"];
    if (typeof effort === "string" && effort.trim()) return effort.trim();
  }
  return undefined;
}

function rejectThinkingOff(source: Record<string, unknown>, label: string): void {
  const reasons = thinkingOffReasons(source);
  if (reasons.length > 0) {
    throw new PiRouteDeniedError(
      PI_CLAUDE_ROUTE_NAME,
      `Claude transport never sends a thinking-off request (${label}: ${reasons.join(", ")})`
    );
  }
}

function assertModelId(id: unknown, expectedModel: string | undefined): void {
  const allowed = expectedModel ?? PI_CLAUDE_MODELS.join(" or ");
  const matches = expectedModel !== undefined ? id === expectedModel : isPiClaudeModel(id);
  if (!matches) {
    throw new PiRouteDeniedError(
      PI_CLAUDE_ROUTE_NAME,
      `Claude transport serves only ${allowed}, got ${typeof id === "string" ? id : "(unknown)"}`
    );
  }
}

/**
 * Fail closed when a single outbound request drifts off the Claude contract.
 * Checks the model identity (the route's exact model when supplied),
 * every effort-shaped field, and any thinking-off setting; a present effort
 * other than `high` throws, and a missing value is filled with `high` so the
 * wire never silently lowers effort or turns thinking off.
 */
export function assertPiClaudeRequest(
  model: unknown,
  options: Record<string, unknown> | undefined,
  payload?: Record<string, unknown> | undefined,
  expectedModel?: string
): void {
  const id = (model as { id?: unknown } | null | undefined)?.id;
  assertModelId(id, expectedModel);
  const opts = options ?? {};
  for (const key of ["reasoningEffort", "reasoning", "thinkingLevel", "effort"] as const) {
    const effort = effortOf((opts as Record<string, unknown>)[key]);
    if (effort !== undefined && effort.toLowerCase() !== PI_CLAUDE_EFFORT) {
      throw new PiRouteDeniedError(
        PI_CLAUDE_ROUTE_NAME,
        `Claude transport needs reasoning effort ${PI_CLAUDE_EFFORT}, got ${key}=${effort}`
      );
    }
  }
  rejectThinkingOff(opts, "options");
  if (payload !== undefined) {
    const payloadModel = (payload as Record<string, unknown>)["model"];
    if (typeof payloadModel === "string") {
      if (expectedModel !== undefined) {
        if (payloadModel !== expectedModel) {
          throw new PiRouteDeniedError(
            PI_CLAUDE_ROUTE_NAME,
            `Claude payload model must be ${expectedModel}, got ${payloadModel}`
          );
        }
      } else if (!isPiClaudeModel(payloadModel)) {
        throw new PiRouteDeniedError(
          PI_CLAUDE_ROUTE_NAME,
          `Claude payload model must be ${PI_CLAUDE_MODELS.join(" or ")}, got ${payloadModel}`
        );
      }
    }
    const reasoning = (payload as Record<string, unknown>)["reasoning"];
    if (reasoning !== undefined && reasoning !== null && typeof reasoning === "object") {
      const effort = effortOf((reasoning as Record<string, unknown>)["effort"]);
      if (effort !== undefined && effort.toLowerCase() !== PI_CLAUDE_EFFORT) {
        throw new PiRouteDeniedError(
          PI_CLAUDE_ROUTE_NAME,
          `Claude payload reasoning effort must be ${PI_CLAUDE_EFFORT}, got ${effort}`
        );
      }
    }
    rejectThinkingOff(payload as Record<string, unknown>, "payload");
  }
}

type PiClaudeStreamFn = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

/**
 * Wrap a provider API surface so every request carries the Claude contract:
 * the exact model plus explicit effort `high` and no thinking-off setting. A
 * drift throws `PiRouteDeniedError` before any helper spawn; nothing is
 * silently lowered, aliased, or switched to API-credit billing.
 */
export function withPiClaudeTransport<TStreams>(streams: TStreams, expectedModel?: string): TStreams {
  const source = streams as {
    stream?: PiClaudeStreamFn;
    streamSimple?: PiClaudeStreamFn;
  };
  const wrap = (fn: PiClaudeStreamFn | undefined): PiClaudeStreamFn | undefined =>
    fn
      ? async (model: unknown, context: unknown, options?: Record<string, unknown>) => {
          assertPiClaudeRequest(model, options, undefined, expectedModel);
          const current: Record<string, unknown> = { ...(options ?? {}) };
          if (effortOf(current["reasoningEffort"]) === undefined) current["reasoningEffort"] = PI_CLAUDE_EFFORT;
          if (effortOf(current["reasoning"]) === undefined) current["reasoning"] = PI_CLAUDE_EFFORT;
          if (effortOf(current["thinkingLevel"]) === undefined) current["thinkingLevel"] = PI_CLAUDE_EFFORT;
          const prevOnPayload = current["onPayload"] as
            | ((params: Record<string, unknown>, model: unknown) => unknown)
            | undefined;
          current["onPayload"] = (params: Record<string, unknown>, payloadModel: unknown) => {
            assertPiClaudeRequest(payloadModel ?? model, current, params, expectedModel);
            if (prevOnPayload) return prevOnPayload(params, payloadModel);
            return undefined;
          };
          return fn(model, context, current);
        }
      : fn;
  return {
    ...(streams as Record<string, unknown>),
    ...(source.stream ? { stream: wrap(source.stream) } : {}),
    ...(source.streamSimple ? { streamSimple: wrap(source.streamSimple) } : {}),
  } as TStreams;
}
