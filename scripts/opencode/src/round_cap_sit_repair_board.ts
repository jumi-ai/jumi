import { isBoardCandidateClosed } from "./board_recovery_closure.ts";
import { type CapIssueResult, type CapIssueSession, classifyCapIssue } from "./round_cap_issue.ts";
import type { RoundCapLatchedIssue } from "./round_cap_settlement.ts";
import type { RoundCapSitRepairInput } from "./round_cap_sit_repair.ts";
import type { RouterSitRecord } from "./router_sits.ts";

type RoundCapSitIssueCheck = (owner: string, repo: string, issueNumber: number) => Promise<boolean>;

type RoundCapSitIssueCheckOption =
  | RoundCapSitIssueCheck
  | {
      isOpen?: (owner: string, repo: string, issueNumber: number) => Promise<boolean>;
      isIssueOpen?: (owner: string, repo: string, issueNumber: number) => Promise<boolean>;
      issueOpen?: (owner: string, repo: string, issueNumber: number) => Promise<boolean>;
      check?: (owner: string, repo: string, issueNumber: number) => Promise<CapIssueResult>;
    };

function rawIssueIsOpen(value: unknown, expectedNumber: number): boolean {
  if (value === true) return true;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (rec.state === "open" && rec.issue !== null && typeof rec.issue === "object") return true;
  }
  return classifyCapIssue(value, undefined, expectedNumber).state === "open";
}

function resolveIssueCheck(option: RoundCapSitIssueCheckOption | undefined): RoundCapSitIssueCheck {
  if (option === undefined) return async () => false;
  if (typeof option === "function") {
    return async (owner, repo, issueNumber) => {
      try {
        const value = await option(owner, repo, issueNumber);
        return rawIssueIsOpen(value, issueNumber);
      } catch {
        return false;
      }
    };
  }
  const session = option as Partial<CapIssueSession> & {
    isIssueOpen?: (owner: string, repo: string, issueNumber: number) => Promise<boolean>;
    issueOpen?: (owner: string, repo: string, issueNumber: number) => Promise<boolean>;
    check?: (owner: string, repo: string, issueNumber: number) => Promise<CapIssueResult>;
  };
  if (typeof session.isOpen === "function") {
    return async (owner, repo, issueNumber) => {
      try {
        return (await session.isOpen!(owner, repo, issueNumber)) === true;
      } catch {
        return false;
      }
    };
  }
  const checkOpen = session.isIssueOpen ?? session.issueOpen;
  if (typeof checkOpen === "function") {
    return async (owner, repo, issueNumber) => {
      try {
        return (await checkOpen(owner, repo, issueNumber)) === true;
      } catch {
        return false;
      }
    };
  }
  if (typeof session.check === "function") {
    return async (owner, repo, issueNumber) => {
      try {
        return (await session.check!(owner, repo, issueNumber))?.state === "open";
      } catch {
        return false;
      }
    };
  }
  return async () => false;
}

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
  isIssueOpen?(entry: RoundCapLatchedIssue): Promise<boolean>;
}): Promise<RouterSitRecord[]> {
  const handled = new Set<string>();
  const candidates: Array<{ entry: RoundCapLatchedIssue; key: string }> = [];
  for (const entry of input.latched) {
    const key = `${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}#${entry.issueNumber}`;
    if (handled.has(key) || input.busyKeys.has(key)) continue;
    handled.add(key);
    try {
      if (input.isClosed && (await input.isClosed(entry))) continue;
    } catch {
      continue;
    }
    candidates.push({ entry, key });
  }
  const openChecks = await Promise.all(
    candidates.map(async (candidate) => {
      if (!input.isIssueOpen) return false;
      try {
        return (await input.isIssueOpen(candidate.entry)) === true;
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
  closedKeys?: ReadonlySet<string> | RoundCapSitIssueCheckOption,
  issueCheck?: RoundCapSitIssueCheckOption
): Promise<RouterSitRecord[]> {
  try {
    const latched = await store.listRoundCapLatchedIssues?.(200);
    const atomicRepair = typeof store.repairRoundCapSit === "function";
    if (!latched?.length || (!atomicRepair && (!store.sits.remember || typeof store.sits.get !== "function"))) {
      return [];
    }
    const rawClosed = closedKeys as unknown;
    const closedIsIssueCheck =
      typeof rawClosed === "function" ||
      (rawClosed !== null &&
        typeof rawClosed === "object" &&
        !(rawClosed instanceof Set) &&
        ("isOpen" in rawClosed || "isIssueOpen" in rawClosed || "issueOpen" in rawClosed || "check" in rawClosed));
    const effectiveClosedKeys = closedIsIssueCheck ? undefined : (closedKeys as ReadonlySet<string> | undefined);
    const effectiveIssueCheck =
      issueCheck ?? (closedIsIssueCheck ? (rawClosed as RoundCapSitIssueCheckOption) : undefined);
    const closedSet = effectiveClosedKeys ? new Set(effectiveClosedKeys) : undefined;
    const checkIssue = resolveIssueCheck(effectiveIssueCheck);
    return await repairRoundCapSits({
      latched,
      busyKeys,
      isIssueOpen: (entry: RoundCapLatchedIssue) => checkIssue(entry.owner, entry.repo, entry.issueNumber),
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
