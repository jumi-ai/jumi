/**
 * Shared merge-only push settlement (follow-up and conflict).
 *
 * Extracted from `implement.ts` to keep that file within the file-size
 * ratchet: the merged head inherits the previous head's known writers plus
 * any runner that resolved conflicts during the merge. A pure git merge adds
 * no model author: when the merged collector names no writer (no contributors
 * and no publisher: unknown previous head + no resolving runner) the intent
 * is abandoned so the head stays `unknown` instead of recording a `known`
 * head with zero writers that would refuse independent review forever.
 * A publisher-only collector still confirms: the publisher family stays
 * excluded from independent review.
 */
import { confirmProvenancePublication, type ImplementOptions, provenanceForgeFor } from "./implement.ts";
import { ProvenanceCollector } from "./provenance.ts";
import type { NamedRunner, RunnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";

async function abandonProvenanceIntent(
  opts: Pick<ImplementOptions, "provenance" | "provenanceJob" | "logger">,
  reason: string,
  log: (message: string) => void
): Promise<void> {
  if (!opts.provenance || !opts.provenanceJob) return;
  try {
    await opts.provenance.abandonIntent(opts.provenanceJob.jobId, reason);
  } catch (err) {
    log(`provenance abandon unavailable: ${errorMessage(err)}`);
  }
}

export async function confirmMergeOnlyProvenance(
  opts: Pick<ImplementOptions, "provenance" | "provenanceJob" | "job" | "logger"> & {
    chain?: readonly NamedRunner[];
  },
  input: {
    prNumber: number;
    branch: string;
    headSha: string;
    previousHeadSha: string;
    owner: string;
    repo: string;
    mergeContributors?: readonly RunnerStamp[];
    mergeRunner?: RunnerStamp;
    mergeRunnerChainIndex?: number;
    extraCollector?: ProvenanceCollector;
  },
  log: (message: string) => void
): Promise<void> {
  if (!opts.provenance || !opts.provenanceJob) return;
  if (!input.headSha) return;
  try {
    const forge = provenanceForgeFor(opts);
    // A failed previous-head read must stay distinct from empty/unknown and
    // fail closed: let it throw to the outer best-effort catch so the intent
    // stays pending for a later round instead of recording `unknown`.
    const previous = await opts.provenance.getByHead(forge, input.owner, input.repo, input.previousHeadSha);
    const collector = new ProvenanceCollector(opts.chain);
    if (previous && previous.contributors.length > 0) {
      collector.noteContributors(previous.contributors, previous.publisher ?? null);
    } else if (previous?.publisher) {
      collector.noteContributors([], previous.publisher);
    }
    if (input.extraCollector) {
      const extraContributors = input.extraCollector.getContributors();
      const extraPublisher = input.extraCollector.getPublisher() ?? null;
      if (extraContributors.length > 0 || extraPublisher) {
        collector.noteContributors(extraContributors, extraPublisher);
      }
    }
    if (input.mergeContributors && input.mergeContributors.length > 0) {
      collector.noteContributors(input.mergeContributors, input.mergeRunner ?? null);
    } else if (input.mergeRunner) {
      collector.noteRunner(input.mergeRunner, input.mergeRunnerChainIndex);
    }
    // isEmpty() covers both contributors and publisher: a publisher-only
    // collector still confirms so the publisher family stays excluded.
    if (collector.isEmpty()) {
      await abandonProvenanceIntent(opts, "merge-only push with unknown authorship", log);
    } else {
      await confirmProvenancePublication(
        opts,
        { prNumber: input.prNumber, branch: input.branch, headSha: input.headSha, collector },
        log
      );
    }
  } catch {
    // Best-effort: the push already landed; a failed settlement keeps the
    // pending intent for a later round rather than failing the merge.
  }
}
