/**
 * Sol bearer mount guard (split from `pi_sol.ts` to keep the file-size
 * ratchet green).
 *
 * Jobs mount the published Sol Secret at a path the Pi shell sandbox cannot
 * read. This module owns the path check: `realpath` the raw mount path
 * first (Kubernetes Secret mounts are symlinks), then refuse it when it
 * falls under any root the shell sandbox policy grants read access. The
 * root set is derived from the policy itself
 * (`piReviewShellSandboxRules`), never a second hand-kept list.
 *
 * The env var name stays owned by `pi_sol.ts` (`PI_SOL_KEY_FILE_ENV`) and
 * is passed in as `envKey` so the error names the deployment-facing
 * variable without a module cycle.
 */

export interface SolBearerGuardOpts {
  workdir?: string;
  scratchDir?: string;
  gitDirs?: readonly string[];
  realpath?: (path: string) => Promise<string>;
}

export async function assertSolBearerPathOutsideSandbox(
  raw: string,
  opts: SolBearerGuardOpts = {},
  envKey: string,
  envWorkdir?: string
): Promise<string> {
  const { piReviewShellSandboxRules } = await import("./review_sandbox.ts");
  const { childScratchDir } = await import("./engine_scratch.ts");
  const workdir = opts.workdir ?? envWorkdir?.trim() ?? process.env.WORKDIR?.trim() ?? "/work";
  const scratchDir = opts.scratchDir ?? childScratchDir(workdir);
  const rules = piReviewShellSandboxRules({ workdir, scratchDir, gitDirs: [...(opts.gitDirs ?? [])] });
  const roots = [...rules.readWrite, ...rules.readOnly, ...rules.devices];
  const realpathFn =
    opts.realpath ??
    (async (p: string) => {
      const { realpath } = await import("node:fs/promises");
      return realpath(p);
    });
  const { isAbsolute } = await import("node:path");
  if (!isAbsolute(raw)) {
    throw new Error(
      `${envKey} must be an absolute mount path (got ${JSON.stringify(raw)}); ` +
        `relative paths resolve against the job cwd inside the Pi shell sandbox readable roots`
    );
  }
  let resolved: string;
  try {
    resolved = await realpathFn(raw);
  } catch {
    // Missing file: resolve the nearest existing parent so a not-yet-mounted
    // path is still checked against the sandbox roots lexically.
    try {
      const { dirname, join } = await import("node:path");
      const parentReal = await realpathFn(dirname(raw));
      const base = raw.split("/").pop() ?? "";
      resolved = base ? join(parentReal, base) : parentReal;
    } catch {
      // Fail closed: only absolute paths reach here (relative rejected
      // above), so the lexical prefix check below still applies.
      resolved = raw;
    }
  }
  const under = (root: string): boolean => resolved === root || resolved.startsWith(`${root}/`);
  if (roots.some(under)) {
    throw new Error(
      `${envKey} must mount outside the Pi shell sandbox readable roots (${resolved}); ` +
        `move the Secret mount outside the checkout, scratch, and system read paths`
    );
  }
  return resolved;
}
