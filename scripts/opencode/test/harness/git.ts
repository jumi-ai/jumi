import { lstat, readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { GitRunner } from "../../src/workspace.ts";

export interface FakeGitOptions {
  head?: string;
  porcelain?: string;
  baseReviewMd?: string;
}

/**
 * Shared frozen git runner. Defaults match every previous `frozenGit` copy:
 * `rev-parse` -> head, `status` -> porcelain, `ls-files`/`checkout` -> "".
 * `ls-tree`/`show` serve `baseReviewMd` exactly like `review.test.ts`; when it
 * is unset `ls-tree` returns "" (the `review_excludes` behaviour) and `show`
 * throws (no previous caller without `baseReviewMd` calls it).
 */
export function fakeGit(opts: FakeGitOptions | string = {}): GitRunner {
  const resolved: FakeGitOptions = typeof opts === "string" ? { head: opts } : opts;
  const head = resolved.head ?? "headsha";
  const porcelain = resolved.porcelain ?? "?? JUMI_REVIEW.md";
  return (async (args: string[]) => {
    if (args[0] === "rev-parse") return head;
    if (args[0] === "status") return porcelain;
    if (args[0] === "ls-files") return "";
    if (args[0] === "checkout") return "";
    if (args[0] === "ls-tree") {
      if (resolved.baseReviewMd === undefined) return "";
      const size = Buffer.byteLength(resolved.baseReviewMd, "utf8");
      return `100644 blob ${"b".repeat(40)} ${size}\tREVIEW.md`;
    }
    if (args[0] === "show") {
      if (resolved.baseReviewMd === undefined) throw new Error(`unexpected git ${args.join(" ")}`);
      return resolved.baseReviewMd;
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  }) as GitRunner;
}

/** Legacy aliases so migrated call sites keep their `frozenGit()` shape. */
export const frozenGit = fakeGit;
export const frozenGitRunner = fakeGit;

/**
 * Serve a directory of bare Git repositories over dumb HTTP (`update-server-info`
 * + static files) on a loopback port. Used by tests that clone or fetch from an
 * `http://127.0.0.1:<port>/<owner>/<repo>.git` origin without a real forge.
 */
export function startOrigin(originRoot: string): { port: number; stop: () => void } {
  const root = resolve(originRoot);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("no", { status: 405 });
      const rel = decodeURIComponent(url.pathname);
      const file = resolve(root, `.${rel}`);
      if (file !== root && !file.startsWith(`${root}${sep}`)) return new Response("no", { status: 404 });
      const info = await lstat(file).catch(() => undefined);
      if (!info?.isFile()) return new Response("missing", { status: 404 });
      const data = await readFile(file);
      const contentType = file.endsWith(".pack")
        ? "application/x-git-packed-objects"
        : file.endsWith(".idx")
          ? "application/x-git-packed-objects-toc"
          : "text/plain";
      return new Response(request.method === "HEAD" ? null : data, {
        status: 200,
        headers: { "Content-Type": contentType, "Content-Length": String(data.byteLength) },
      });
    },
  });
  if (!server.port) throw new Error("origin server did not bind a port");
  return { port: server.port, stop: () => server.stop(true) };
}
