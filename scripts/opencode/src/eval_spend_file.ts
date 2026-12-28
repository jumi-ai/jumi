/**
 * Shared eval spend file (jumi#1316).
 *
 * One budget shared across evals in a night. Missing file is zero;
 * an existing unmeasurable marker stops the next eval instead of
 * silently renewing from a numeric subtotal; an invalid file or a
 * failed persistence surfaces a nonzero stop.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Marker persisted when a budgeted run turns unmeasurable. */
export const EVAL_SPEND_UNMEASURABLE_MARKER = "budget-unmeasurable" as const;

/** Spend carried in from a previous eval via `--spend-file`. Reads the
 * entire file: blank, malformed (extra tokens), unreadable, or a persisted
 * stop ends the invocation nonzero before inference. An initially absent
 * file is zero. */
export async function readEvalSpendFile(
  path: string | undefined | null,
  opts?: { allowUnmeasurableMarker?: boolean }
): Promise<number> {
  if (!path?.trim()) return 0;
  const target = path.trim();
  let text: string;
  try {
    text = await readFile(target, "utf8");
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT") return 0;
    throw new Error(
      `eval spend file unreadable ${JSON.stringify(target)}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(
      `eval spend file invalid ${JSON.stringify(target)}: want a number >= 0 or ${EVAL_SPEND_UNMEASURABLE_MARKER}`
    );
  }
  if (/\s/.test(trimmed)) {
    // Read the entire file: more than one token is malformed, never a
    // silent subtotal. A persisted stop with trailing content is also
    // malformed unless it is exactly the marker.
    const first = trimmed.split(/\s+/)[0] ?? "";
    if (first.toLowerCase() !== EVAL_SPEND_UNMEASURABLE_MARKER) {
      throw new Error(
        `eval spend file invalid ${JSON.stringify(target)}: want a number >= 0 or ${EVAL_SPEND_UNMEASURABLE_MARKER}`
      );
    }
    throw new Error(
      `eval spend file invalid ${JSON.stringify(target)}: want a number >= 0 or ${EVAL_SPEND_UNMEASURABLE_MARKER}`
    );
  }
  if (trimmed.toLowerCase() === EVAL_SPEND_UNMEASURABLE_MARKER) {
    if (opts?.allowUnmeasurableMarker) return Number.NaN;
    throw new Error(
      "eval budget unmeasurable: incomplete spend evidence from a previous run (token counts may be partial), so --budget-usd cannot be enforced"
    );
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `eval spend file invalid ${JSON.stringify(target)}: want a number >= 0 or ${EVAL_SPEND_UNMEASURABLE_MARKER}`
    );
  }
  return value;
}

/** Persist the running total so the next eval in the night shares the budget. */
export async function writeEvalSpendFile(path: string | undefined | null, totalUsd: number): Promise<void> {
  if (!path?.trim()) return;
  if (!Number.isFinite(totalUsd) || totalUsd < 0) {
    throw new Error(`refusing to persist invalid eval spend total ${String(totalUsd)}`);
  }
  const target = path.trim();
  await mkdir(dirname(target), { recursive: true });
  try {
    await writeFile(target, `${totalUsd}\n`, "utf8");
  } catch (err) {
    throw new Error(
      `eval spend file unwritable ${JSON.stringify(target)}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Persist the unmeasurable stop so the next eval in the night shares it. */
export async function writeEvalSpendUnmeasurable(path: string | undefined | null): Promise<void> {
  if (!path?.trim()) return;
  const target = path.trim();
  await mkdir(dirname(target), { recursive: true });
  try {
    await writeFile(target, `${EVAL_SPEND_UNMEASURABLE_MARKER}\n`, "utf8");
  } catch (err) {
    throw new Error(
      `eval spend file unwritable ${JSON.stringify(target)}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
