/**
 * Lazy per-attempt skill-pack selection shared by the Pi review and worker
 * hops (jumi#1609). Loads once at the first eligible route admission, keeps
 * the verified snapshot for every later route handoff and verify repair turn,
 * and saves a pack failure as a terminal error with no attempt stamp before
 * inference. Role cleanup runs before that save so a refused save cannot undo
 * it. Kept out of pi_jobs.ts for the file-size ratchet.
 */

import { EngineFailedError } from "./engine.ts";
import {
  loadPiSkillPacksForRepo,
  PiSkillPackError,
  type PiSkillPackRole,
  type VerifiedPiSkillPack,
} from "./pi_skill_packs.ts";
import type { PersistReviewResult } from "./review.ts";

export interface PiSkillPackGate {
  ensure: () => Promise<void>;
  packs: () => readonly VerifiedPiSkillPack[];
  fail: (err: unknown) => Promise<never>;
}

export function piSkillPackGate(opts: {
  file?: string | null;
  owner: string;
  repo: string;
  role: PiSkillPackRole;
  forbiddenRoots: readonly string[];
  save: (result: PersistReviewResult) => Promise<void>;
  log: (message: string) => void;
  beforeFail?: () => void;
}): PiSkillPackGate {
  let packs: readonly VerifiedPiSkillPack[] = [];
  let load: Promise<void> | undefined;
  return {
    ensure: () => {
      load ??= loadPiSkillPacksForRepo({
        file: opts.file,
        owner: opts.owner,
        repo: opts.repo,
        role: opts.role,
        forbiddenRoots: opts.forbiddenRoots,
      }).then((loaded) => {
        packs = loaded;
      });
      return load;
    },
    packs: () => packs,
    fail: async (err) => {
      if (!(err instanceof PiSkillPackError)) throw err;
      opts.log(err.message);
      opts.beforeFail?.();
      await opts.save({ kind: "error", error: err.message });
      throw new EngineFailedError(err.message, false);
    },
  };
}
