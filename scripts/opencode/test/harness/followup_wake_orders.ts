import {
  isMarkPublishedRefusedError,
  type ReviewJobRecord,
  type ReviewJobStore,
  workerJobKey,
} from "../../src/review_jobs.ts";
import type { IssueJob } from "../../src/types.ts";
import { makeIssueJob } from "../fixtures.ts";

const OWNER = "o";
const REPO = "r";
const ISSUE = 12;
const PR = 100;
const HEAD = "head-1";

const DELIVERY_A = "delivery-a";
const DELIVERY_B = "delivery-b";
const DELIVERY_C = "delivery-c";

const FIRST_OWNER = "owner-1";
const SECOND_OWNER = "owner-2";
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 5;
const DRAIN_LIMIT = 10;
const BASE_NOW = new Date("2035-01-01T00:00:00.000Z");
const EXPIRY_NOW = new Date(BASE_NOW.getTime() + LEASE_MS + 1);
const DRAIN_NOW = new Date(BASE_NOW.getTime() + LEASE_MS * 3);
const KINDS = ["follow-up"] as const;

type WakeOrderEvent = "expiry" | "B" | "redeliver A" | "redeliver B" | "cancel" | "C" | "settle";

const WAKE_ORDER_EVENTS: readonly WakeOrderEvent[] = [
  "expiry",
  "B",
  "redeliver A",
  "redeliver B",
  "cancel",
  "C",
  "settle",
];

interface CaseContext {
  storeLabel: string;
  order: readonly WakeOrderEvent[];
}

interface FollowUpWakeOrderOutcome {
  leaseDeliveries: string[];
  causes: Array<{ delivery: string; state: string; parkReason: string | null }>;
  rows: Array<{ delivery: string; state: string }>;
}

function orderText(order: readonly WakeOrderEvent[]): string {
  return order.join(", ");
}

function failCase(ctx: CaseContext, step: string, rule: string, detail?: string): never {
  const suffix = detail ? `: ${detail}` : "";
  throw new Error(
    `${ctx.storeLabel} | order: [${orderText(ctx.order)}] | step: ${step} | broken rule: ${rule}${suffix}`
  );
}

function errorText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

async function storeCall<T>(ctx: CaseContext, step: string, operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(
      `${ctx.storeLabel} | order: [${orderText(ctx.order)}] | step: ${step} | unexpected ${operation} lookup or write error: ${errorText(err)}`,
      { cause: err }
    );
  }
}

function sameIds(left: readonly { id: number }[], right: readonly { id: number }[]): boolean {
  if (left.length !== right.length) return false;
  const leftIds = left.map((row) => row.id).sort((a, b) => a - b);
  const rightIds = right.map((row) => row.id).sort((a, b) => a - b);
  return leftIds.every((id, index) => id === rightIds[index]);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function followUpJob(delivery: string, marker: string): IssueJob {
  return makeIssueJob({
    delivery,
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    mode: "follow-up",
    prNumber: PR,
    headSha: HEAD,
    title: `Follow-up ${marker}`,
    body: `Follow-up body ${marker}`,
    trigger: {
      event: "issue_comment",
      commentId: marker.charCodeAt(0),
      sender: `sender-${marker}`,
      body: `comment-${marker}`,
    },
  });
}

function expectedPostSetupLeaseDeliveries(order: readonly WakeOrderEvent[]): string[] {
  const expiry = order.indexOf("expiry");
  const cancel = order.indexOf("cancel");
  const b = order.indexOf("B");
  const c = order.indexOf("C");
  const expected: string[] = [];
  if (expiry < cancel) expected.push(DELIVERY_A);
  const arrivals: Array<{ pos: number; delivery: string }> = [];
  if (b > cancel) arrivals.push({ pos: b, delivery: DELIVERY_B });
  arrivals.push({ pos: c, delivery: DELIVERY_C });
  arrivals.sort((left, right) => left.pos - right.pos);
  expected.push(...arrivals.map((arrival) => arrival.delivery));
  return expected;
}

function compareCauses(left: FollowUpWakeOrderOutcome["causes"], right: FollowUpWakeOrderOutcome["causes"]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function enumerateFollowUpWakeOrders(): WakeOrderEvent[][] {
  const orders: WakeOrderEvent[][] = [];
  const used = WAKE_ORDER_EVENTS.map(() => false);
  const current: WakeOrderEvent[] = [];
  const walk = (): void => {
    if (current.length === WAKE_ORDER_EVENTS.length) {
      const position = (event: WakeOrderEvent) => current.indexOf(event);
      if (
        position("B") < position("redeliver B") &&
        position("cancel") < position("C") &&
        position("expiry") < position("settle")
      ) {
        orders.push([...current]);
      }
      return;
    }
    for (let index = 0; index < WAKE_ORDER_EVENTS.length; index++) {
      if (used[index]) continue;
      used[index] = true;
      current.push(WAKE_ORDER_EVENTS[index]!);
      walk();
      current.pop();
      used[index] = false;
    }
  };
  walk();
  return orders;
}

export async function runFollowUpWakeOrder(
  store: ReviewJobStore,
  storeLabel: string,
  order: readonly WakeOrderEvent[]
): Promise<FollowUpWakeOrderOutcome> {
  const ctx: CaseContext = { storeLabel, order };
  const jobA = followUpJob(DELIVERY_A, "A");
  const jobB = followUpJob(DELIVERY_B, "B");
  const jobC = followUpJob(DELIVERY_C, "C");
  const key = workerJobKey(jobA);
  const cancelPosition = order.indexOf("cancel");
  const bPosition = order.indexOf("B");
  const cPosition = order.indexOf("C");
  const bBeforeCancel = bPosition < cancelPosition;
  const bAfterCancel = !bBeforeCancel;

  const setupEnqueue = await storeCall(ctx, "setup", "enqueue A", () => store.enqueueIssue(jobA));
  if (!setupEnqueue.queued) {
    failCase(ctx, "setup", "setup enqueues a queued follow-up for A", "enqueueIssue returned queued false");
  }
  const firstLease = await storeCall(ctx, "setup", "lease A", () =>
    store.lease(FIRST_OWNER, LEASE_MS, BASE_NOW, KINDS)
  );
  if (!firstLease) {
    failCase(ctx, "setup", "setup leases A", "lease returned no job");
  }
  if (
    firstLease.delivery !== DELIVERY_A ||
    firstLease.state !== "leased" ||
    firstLease.leasedBy !== FIRST_OWNER ||
    firstLease.resultMarkdown != null ||
    firstLease.resultReason != null ||
    firstLease.attempt !== 0
  ) {
    failCase(
      ctx,
      "setup",
      "setup leases A with no saved result and retries left",
      `got ${JSON.stringify({
        id: firstLease.id,
        delivery: firstLease.delivery,
        state: firstLease.state,
        leasedBy: firstLease.leasedBy,
        resultMarkdown: firstLease.resultMarkdown,
        resultReason: firstLease.resultReason,
        attempt: firstLease.attempt,
      })}`
    );
  }
  const originalAId = firstLease.id;

  let cancelExecuted = false;
  let bPendingAtCancel = false;
  let expiryLeasedJob: ReviewJobRecord | undefined;
  const postSetupLeaseDeliveries: string[] = [];

  const observeLease = (step: string, job: ReviewJobRecord | undefined, afterCancel: boolean): void => {
    if (!job) return;
    postSetupLeaseDeliveries.push(job.delivery);
    if (afterCancel && (job.delivery === DELIVERY_A || (bBeforeCancel && job.delivery === DELIVERY_B))) {
      failCase(
        ctx,
        step,
        "After the cancel, neither A nor a B that arrived before the cancel is leased",
        `leased ${job.delivery} (row ${job.id})`
      );
    }
  };

  const settleLeasedJob = async (step: string, job: ReviewJobRecord): Promise<void> => {
    const leasedBy = job.leasedBy;
    if (!leasedBy) {
      failCase(ctx, step, "settle the job leased by the expiry event", `job ${job.id} has no leasedBy`);
    }
    const cancellationRequested = await storeCall(ctx, step, "isCancelRequested", () =>
      store.isCancelRequested(job.id)
    );
    if (cancellationRequested) {
      await storeCall(ctx, step, "markCancelled", () => store.markCancelled(job.id, leasedBy));
    } else {
      await storeCall(ctx, step, "markPublished", () => store.markPublished(job.id, leasedBy, { state: "succeeded" }));
    }
  };

  for (let index = 0; index < order.length; index++) {
    const event = order[index]!;
    const step = `event ${index + 1} "${event}"`;
    switch (event) {
      case "B": {
        await storeCall(ctx, step, "enqueue B", () => store.enqueueIssue(jobB));
        break;
      }
      case "redeliver A": {
        const rowsBefore = await storeCall(ctx, step, "list rows before redelivery A", () =>
          store.listRowsForNumber(OWNER, REPO, ISSUE)
        );
        const causesBefore = await storeCall(ctx, step, "list causes before redelivery A", () =>
          store.wakeCauses.list(key)
        );
        const redelivered = await storeCall(ctx, step, "redeliver A", () => store.enqueueIssue(jobA));
        const rowsAfter = await storeCall(ctx, step, "list rows after redelivery A", () =>
          store.listRowsForNumber(OWNER, REPO, ISSUE)
        );
        const causesAfter = await storeCall(ctx, step, "list causes after redelivery A", () =>
          store.wakeCauses.list(key)
        );
        if (redelivered.queued) {
          failCase(ctx, step, "A redelivery adds no job and no cause", "enqueueIssue returned queued true");
        }
        if (!sameIds(rowsBefore, rowsAfter)) {
          failCase(
            ctx,
            step,
            "A redelivery adds no job and no cause",
            `rows before [${rowsBefore.map((row) => row.id).join(", ")}], after [${rowsAfter
              .map((row) => row.id)
              .join(", ")}]`
          );
        }
        if (!sameIds(causesBefore, causesAfter)) {
          failCase(
            ctx,
            step,
            "A redelivery adds no job and no cause",
            `causes before [${causesBefore.map((cause) => cause.id).join(", ")}], after [${causesAfter
              .map((cause) => cause.id)
              .join(", ")}]`
          );
        }
        break;
      }
      case "redeliver B": {
        const redelivered = await storeCall(ctx, step, "redeliver B", () => store.enqueueIssue(jobB));
        if (redelivered.queued) {
          failCase(ctx, step, "B redelivery adds no job and no cause", "enqueueIssue returned queued true");
        }
        break;
      }
      case "cancel": {
        const causesBefore = await storeCall(ctx, step, "list causes before cancel", () => store.wakeCauses.list(key));
        const bCauseBefore = causesBefore.find((cause) => cause.delivery === DELIVERY_B);
        bPendingAtCancel = bCauseBefore?.state === "pending";
        await storeCall(ctx, step, "clear issue skip latch", () => store.clearIssueSkipLatch(OWNER, REPO, ISSUE));
        await storeCall(ctx, step, "cancel queued issue work", () => store.cancelQueuedForIssue(OWNER, REPO, ISSUE));
        cancelExecuted = true;
        if (bPendingAtCancel) {
          const bCauseAfter = await storeCall(ctx, step, "read B cause after cancel", () =>
            store.wakeCauses.get(key, `delivery:${DELIVERY_B}`)
          );
          if (bCauseAfter?.state !== "parked" || bCauseAfter.parkReason !== "generation-reset") {
            failCase(
              ctx,
              step,
              "If B was pending at the cancel, it is parked as generation-reset",
              `got ${JSON.stringify(
                bCauseAfter
                  ? {
                      state: bCauseAfter.state,
                      parkReason: bCauseAfter.parkReason,
                    }
                  : null
              )}`
            );
          }
        }
        break;
      }
      case "C": {
        await storeCall(ctx, step, "enqueue C", () => store.enqueueIssue(jobC));
        break;
      }
      case "expiry": {
        await storeCall(ctx, `${step} reclaim`, "reclaimExpired", () =>
          store.reclaimExpired(MAX_ATTEMPTS, EXPIRY_NOW, LEASE_MS, KINDS)
        );
        let refused = false;
        try {
          await store.markPublished(originalAId, FIRST_OWNER, { state: "succeeded" });
        } catch (err) {
          if (isMarkPublishedRefusedError(err)) {
            refused = true;
          } else {
            throw new Error(
              `${storeLabel} | order: [${orderText(order)}] | step: ${step} reclaim | unexpected first owner publish lookup or write error: ${errorText(err)}`,
              { cause: err }
            );
          }
        }
        if (!refused) {
          failCase(
            ctx,
            `${step} reclaim`,
            "Immediately after reclaim, the first owner's attempt to publish A throws MarkPublishedRefusedError",
            "markPublished did not throw MarkPublishedRefusedError"
          );
        }
        if (cancelExecuted) {
          const rowA = await storeCall(ctx, `${step} reclaim`, "read A row after reclaim", () =>
            store.get(originalAId)
          );
          if (!rowA) {
            failCase(
              ctx,
              `${step} reclaim`,
              "If the cancel comes first, reclaim settles A as cancelled",
              `row ${originalAId} is missing`
            );
          }
          if (rowA.state !== "cancelled") {
            failCase(
              ctx,
              `${step} reclaim`,
              "If the cancel comes first, reclaim settles A as cancelled",
              `A state is ${rowA.state}`
            );
          }
        }
        const secondLease = await storeCall(ctx, `${step} lease`, "lease second owner", () =>
          store.lease(SECOND_OWNER, LEASE_MS, EXPIRY_NOW, KINDS)
        );
        if (!cancelExecuted) {
          if (!secondLease) {
            failCase(
              ctx,
              `${step} lease`,
              "If expiry comes before the cancel, the new owner leases A's original row",
              "lease returned no job"
            );
          }
          if (secondLease.id !== originalAId || secondLease.delivery !== DELIVERY_A) {
            failCase(
              ctx,
              `${step} lease`,
              "If expiry comes before the cancel, the new owner leases A's original row",
              `expected row ${originalAId} delivery ${DELIVERY_A}, got row ${secondLease.id} delivery ${secondLease.delivery}`
            );
          }
        }
        observeLease(`${step} lease`, secondLease, cancelExecuted);
        expiryLeasedJob = secondLease;
        break;
      }
      case "settle": {
        if (expiryLeasedJob) {
          await settleLeasedJob(`${step} settle expiry job`, expiryLeasedJob);
        }
        break;
      }
    }
  }

  let drainEmpty = false;
  for (let iteration = 1; iteration <= DRAIN_LIMIT; iteration++) {
    const step = `drain ${iteration}`;
    const job = await storeCall(ctx, step, "lease", () =>
      store.lease(`drain-${iteration}`, LEASE_MS, DRAIN_NOW, KINDS)
    );
    if (!job) {
      drainEmpty = true;
      break;
    }
    observeLease(step, job, true);
    await settleLeasedJob(step, job);
  }
  if (!drainEmpty) {
    failCase(
      ctx,
      `drain limit ${DRAIN_LIMIT}`,
      "lease and settle until nothing is left",
      `still leasing after ${DRAIN_LIMIT} drain steps`
    );
  }

  const finalCauses = await storeCall(ctx, "final", "list wake causes", () => store.wakeCauses.list(key));
  const finalRows = await storeCall(ctx, "final", "list rows", () => store.listRowsForNumber(OWNER, REPO, ISSUE));

  const causeDeliveries = finalCauses.map((cause) => cause.delivery).sort();
  const expectedDeliveries = [DELIVERY_A, DELIVERY_B, DELIVERY_C].sort();
  if (!sameStrings(causeDeliveries, expectedDeliveries)) {
    failCase(
      ctx,
      "final",
      "there is one cause per delivery",
      `got ${JSON.stringify(
        finalCauses.map((cause) => ({
          delivery: cause.delivery,
          state: cause.state,
          parkReason: cause.parkReason,
        }))
      )}`
    );
  }
  const pendingCauses = finalCauses.filter((cause) => cause.state === "pending");
  if (pendingCauses.length > 0) {
    failCase(
      ctx,
      "final",
      "no cause is pending at the end",
      JSON.stringify(
        pendingCauses.map((cause) => ({
          delivery: cause.delivery,
          state: cause.state,
        }))
      )
    );
  }
  const activeRows = finalRows.filter((row) => row.state === "queued" || row.state === "leased");
  if (activeRows.length > 0) {
    failCase(
      ctx,
      "final",
      "no queued or leased job is left",
      JSON.stringify(
        activeRows.map((row) => ({
          id: row.id,
          delivery: row.delivery,
          state: row.state,
        }))
      )
    );
  }
  const aRows = finalRows.filter((row) => row.delivery === DELIVERY_A);
  if (aRows.length !== 1 || aRows[0]!.id !== originalAId) {
    failCase(
      ctx,
      "final",
      "A never gets a second row",
      `A rows ${JSON.stringify(
        aRows.map((row) => ({
          id: row.id,
          delivery: row.delivery,
          state: row.state,
        }))
      )}`
    );
  }
  if (bPendingAtCancel) {
    const bCause = finalCauses.find((cause) => cause.delivery === DELIVERY_B);
    if (bCause?.state !== "parked" || bCause.parkReason !== "generation-reset") {
      failCase(
        ctx,
        "final",
        "If B was pending at the cancel, it is parked as generation-reset",
        JSON.stringify(bCause ? { state: bCause.state, parkReason: bCause.parkReason } : null)
      );
    }
  }

  const cLeaseCount = postSetupLeaseDeliveries.filter((delivery) => delivery === DELIVERY_C).length;
  if (cLeaseCount !== 1) {
    failCase(
      ctx,
      "final",
      "C is leased exactly once",
      `C leased ${cLeaseCount} time(s); leases [${postSetupLeaseDeliveries.join(", ")}]`
    );
  }
  if (bAfterCancel) {
    const bLeaseCount = postSetupLeaseDeliveries.filter((delivery) => delivery === DELIVERY_B).length;
    if (bLeaseCount !== 1) {
      failCase(
        ctx,
        "final",
        "a B that arrived after the cancel is leased exactly once",
        `B leased ${bLeaseCount} time(s); leases [${postSetupLeaseDeliveries.join(", ")}]`
      );
    }
  }
  const expectedArrivals: Array<{ pos: number; delivery: string }> = [];
  if (bAfterCancel) expectedArrivals.push({ pos: bPosition, delivery: DELIVERY_B });
  expectedArrivals.push({ pos: cPosition, delivery: DELIVERY_C });
  expectedArrivals.sort((left, right) => left.pos - right.pos);
  const expectedArrivalDeliveries = expectedArrivals.map((arrival) => arrival.delivery);
  const actualArrivalLeases = postSetupLeaseDeliveries.filter(
    (delivery) => delivery === DELIVERY_B || delivery === DELIVERY_C
  );
  if (!sameStrings(actualArrivalLeases, expectedArrivalDeliveries)) {
    failCase(
      ctx,
      "final",
      "C and a B that arrived after the cancel run in arrival order",
      `expected [${expectedArrivalDeliveries.join(", ")}], got [${actualArrivalLeases.join(", ")}]`
    );
  }
  const expectedLeases = expectedPostSetupLeaseDeliveries(order);
  if (!sameStrings(postSetupLeaseDeliveries, expectedLeases)) {
    failCase(
      ctx,
      "final",
      "lease sequence matches the rule for expiry before cancel or cancel before expiry",
      `expected [${expectedLeases.join(", ")}], got [${postSetupLeaseDeliveries.join(", ")}]`
    );
  }

  const causes = finalCauses
    .map((cause) => ({ delivery: cause.delivery, state: cause.state, parkReason: cause.parkReason }))
    .sort(
      (left, right) =>
        left.delivery.localeCompare(right.delivery) ||
        left.state.localeCompare(right.state) ||
        (left.parkReason ?? "").localeCompare(right.parkReason ?? "")
    );
  const rows = finalRows
    .map((row) => ({ delivery: row.delivery, state: row.state }))
    .sort((left, right) => left.delivery.localeCompare(right.delivery) || left.state.localeCompare(right.state));
  return {
    leaseDeliveries: [...postSetupLeaseDeliveries],
    causes,
    rows,
  };
}

export function compareFollowUpWakeOrderOutcomes(
  order: readonly WakeOrderEvent[],
  leftLabel: string,
  left: FollowUpWakeOrderOutcome,
  rightLabel: string,
  right: FollowUpWakeOrderOutcome
): void {
  const fail = (rule: string, detail: string): never => {
    throw new Error(`${leftLabel} vs ${rightLabel} | order: [${orderText(order)}] | broken rule: ${rule}: ${detail}`);
  };
  if (!sameStrings(left.leaseDeliveries, right.leaseDeliveries)) {
    fail(
      `${leftLabel} and ${rightLabel} lease the same deliveries in the same order`,
      `${leftLabel} [${left.leaseDeliveries.join(", ")}], ${rightLabel} [${right.leaseDeliveries.join(", ")}]`
    );
  }
  if (!compareCauses(left.causes, right.causes)) {
    fail(
      `${leftLabel} and ${rightLabel} end with the same cause states and park reasons`,
      `${leftLabel} ${JSON.stringify(left.causes)}, ${rightLabel} ${JSON.stringify(right.causes)}`
    );
  }
  if (JSON.stringify(left.rows) !== JSON.stringify(right.rows)) {
    fail(
      `${leftLabel} and ${rightLabel} end with the same row states`,
      `${leftLabel} ${JSON.stringify(left.rows)}, ${rightLabel} ${JSON.stringify(right.rows)}`
    );
  }
}
