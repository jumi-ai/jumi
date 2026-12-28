/**
 * Raw spend diagnostics for unknown-spend Pi eval trials (jumi#1565).
 *
 * The diagnostic explains, from observations already made during the trial,
 * why a provider allowance could not be settled. It is raw artifact data for
 * `results.jsonl` / `results-<runId>.jsonl` only: never gate records, never
 * public reporting.
 *
 * Numbers and enumerated codes only: no text, bodies, headers, URLs,
 * credentials, prompts, identifiers, or error details. Provider fault is
 * never assigned.
 */

export type EvalGoRequestResult =
  | "fetch-threw"
  | "non-2xx"
  | "clone-failed"
  | "read-failed"
  | "parse-failed"
  | "no-recognized-usage"
  | "allowance-absent"
  | "allowance-invalid"
  | "allowance-valid";

export interface EvalSpendDiagnosticRequest {
  /** Numeric HTTP status when observed; `null` when unavailable (for example a thrown fetch). */
  status: number | null;
  result: EvalGoRequestResult;
  /** Present only for readable, parsed bodies: true when a non-empty `data:` payload other than `[DONE]` was skipped on JSON decode failure. */
  ignoredInvalidJson?: boolean;
}

export interface EvalSpendDiagnostic {
  capture: "collected" | "empty" | "failed";
  requests: EvalSpendDiagnosticRequest[];
}

/** Capture surface needed to collect receipts and the diagnostic together. */
export interface EvalGoSpendCaptureLike<T> {
  receipts: () => Promise<T[]>;
  requests?: () => EvalSpendDiagnosticRequest[];
}

/**
 * Collect one trial's receipts and diagnostic without throwing. A rejected
 * collection records `capture: "failed"` with an empty request list, never
 * partial or stale entries.
 */
export async function collectEvalGoSpend<T>(
  capture: EvalGoSpendCaptureLike<T>
): Promise<{ receipts: T[]; spendDiagnostic: EvalSpendDiagnostic }> {
  try {
    const receipts = await capture.receipts();
    if (receipts.length === 0) {
      return { receipts, spendDiagnostic: { capture: "empty", requests: [] } };
    }
    const requests = capture.requests ? capture.requests() : [];
    return { receipts, spendDiagnostic: { capture: "collected", requests } };
  } catch {
    return { receipts: [], spendDiagnostic: { capture: "failed", requests: [] } };
  }
}
