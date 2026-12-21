import { isBoardCandidateClosed } from "./board_recovery_closure.ts";
import type { CapIssueSession } from "./round_cap_issue.ts";
import type { RoundCapLatchedIssue } from "./round_cap_settlement.ts";
import type { RoundCapSitRepairInput } from "./round_cap_sit_repair.ts";
import type { RouterSitRecord } from "./router_sits.ts";

async function repairRoundCapSits(input: {
  latched: readonly RoundCapLatchedIssue[];
  busyKeys: ReadonlySet<string>;
  /** Atomic store-side repair; preferred when the store implements it. */
  repairSit?(entry: RoundCapLatchedIssue): Promise<boolean>;
  getSit?(owner: string, repo: string, issueNumber: number): Promise<RouterSitRecord | undefined>;
  remember?(owner: string, repo: string, issueNumber: number): Promise<void>;
  /** Closed/suppressed latched issues are never resurrected (close handler cleared the sit deliberately). */
  isClosed?(entry: RoundCapLatchedIssue): Promise<boolean>;
  /** Live issue evidence: only a confirmed open issue may be restored. */
  issueSession?: CapIssueSession;
}): Promise<RouterSitRecord[]> {
  const handled = new Set<string>();
  const unique: Array<{ entry: RoundCapLatchedIssue; key: string }> = [];
  for (const entry of input.latched) {
    const key = `${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}#${entry.issueNumber}`;
    if (handled.has(key) || input.busyKeys.has(key)) continue;
    handled.add(key);
    unique.push({ entry, key });
  }
  const closedChecks = await Promise.all(
    unique.map(async (candidate) => {
      if (!input.isClosed) return false;
      try {
        return (await input.isClosed(candidate.entry)) === true;
      } catch {
        return true;
      }
    })
  );
  const candidates = unique.filter((_candidate, index) => closedChecks[index] !== true);
  const openChecks = await Promise.all(
    candidates.map(async (candidate) => {
      if (!input.issueSession) return false;
      try {
        const checked = await input.issueSession.check(
          candidate.entry.owner,
          candidate.entry.repo,
          candidate.entry.issueNumber
        );
        return checked.state === "open";
      } catch {
        return false;
      }
    })
  );
  const restored: RouterSitRecord[] = [];
  for (let index = 0; index < candidates.length; index++) {
    if (openChecks[index] !== true) continue;
    const candidate = candidates[index];
    if (!candidate) continue;
    const { entry } = candidate;
    let restoredNow = false;
    try {
      if (input.repairSit) {
        restoredNow = await input.repairSit(entry);
      } else if (input.getSit && input.remember) {
        if (await input.getSit(entry.owner, entry.repo, entry.issueNumber)) continue;
        await input.remember(entry.owner, entry.repo, entry.issueNumber);
        restoredNow = true;
      }
    } catch {
      continue;
    }
    if (!restoredNow) continue;
    const now = Date.now();
    restored.push({
      owner: entry.owner,
      repo: entry.repo,
      number: entry.issueNumber,
      reason: "implement-latch",
      decidedAt: now,
      updatedAt: now,
    });
  }
  return restored;
}

/**
 * Board-read repair entry: restore missing round-cap sits for latched
 * issues with no competing in-flight work, probing each issue's sit by
 * key. Closed/suppressed issues and issues without live open evidence are
 * skipped, so a close handler's sit clear is never resurrected. Never throws
 * to the caller.
 */
export async function repairBoardRoundCapSits(
  store: {
    listRoundCapLatchedIssues?(limit?: number): Promise<RoundCapLatchedIssue[]>;
    repairRoundCapSit?(input: RoundCapSitRepairInput): Promise<boolean>;
    sits: {
      get?(owner: string, repo: string, number: number): Promise<RouterSitRecord | undefined>;
      remember?(owner: string, repo: string, number: number, reason: "implement-latch"): Promise<void>;
    };
  },
  busyKeys: ReadonlySet<string>,
  closedKeys?: ReadonlySet<string>,
  issueSession?: CapIssueSession
): Promise<RouterSitRecord[]> {
  try {
    const latched = await store.listRoundCapLatchedIssues?.(200);
    const atomicRepair = typeof store.repairRoundCapSit === "function";
    if (!latched?.length || (!atomicRepair && (!store.sits.remember || typeof store.sits.get !== "function"))) {
      return [];
    }
    const closedSet = closedKeys ? new Set(closedKeys) : undefined;
    return await repairRoundCapSits({
      latched,
      busyKeys,
      ...(issueSession ? { issueSession } : {}),
      ...(closedSet
        ? {
            isClosed: (entry: RoundCapLatchedIssue) =>
              isBoardCandidateClosed(store.sits, closedSet, entry.owner, entry.repo, entry.issueNumber),
          }
        : {}),
      ...(atomicRepair
        ? {
            repairSit: (entry: RoundCapLatchedIssue) =>
              store.repairRoundCapSit!({
                owner: entry.owner,
                repo: entry.repo,
                issueNumber: entry.issueNumber,
                generation: entry.generation,
                skipReason: entry.skipReason,
              }),
          }
        : {
            getSit: (o: string, r: string, n: number) => store.sits.get!(o, r, n),
            remember: (o: string, r: string, n: number) => store.sits.remember!(o, r, n, "implement-latch"),
          }),
    });
  } catch {
    return [];
  }
}
