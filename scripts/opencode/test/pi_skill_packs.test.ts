import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  loadPiSkillPacksForRepo,
  PI_SKILL_PACK_MAX_MARKDOWN_UNITS,
  PiSkillPackError,
  parsePiSkillPackCatalog,
  piSkillPackDigest,
} from "../src/pi_skill_packs.ts";
import { withTempDirs } from "./harness/temp.ts";

const SECRET = "PACK-SECRET-MARKER-DO-NOT-LOG";
const PLUGIN = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name: "approved-guidance",
  version: "1.2.3",
  description: "Approved review guidance",
  license: "Apache-2.0",
  skills: "./skills",
};

function skillText(name: string, description: string, body = "APPROVED-BODY\n"): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}`;
}

function standardFiles(): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify(PLUGIN, null, 2)}\n`,
    LICENSE: "Apache License\nVersion 2.0\n",
    "skills/approved-review/SKILL.md": skillText("approved-review", "Approved review guidance for acme/app"),
    "skills/approved-review/references/checklist.md": "REFERENCE-BODY\n",
  };
}

function digestOf(files: Record<string, string | Buffer>): string {
  return piSkillPackDigest(
    Object.entries(files).map(
      ([path, content]) => [path, Buffer.isBuffer(content) ? content : Buffer.from(content)] as const
    )
  );
}

async function writeTree(root: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  }
}

interface PackSpec {
  name?: string;
  mount?: string;
  digest?: string;
  roles?: unknown;
  repos?: unknown;
}

function entryJson(spec: PackSpec & { mount: string; digest: string }): Record<string, unknown> {
  return {
    name: spec.name ?? "approved",
    mount: spec.mount,
    digest: spec.digest,
    roles: spec.roles ?? ["review"],
    repos: spec.repos ?? ["acme/app"],
  };
}

async function writeCatalog(dir: string, entries: unknown[]): Promise<string> {
  const path = join(dir, "catalog.json");
  await writeFile(path, JSON.stringify({ packs: entries }));
  return path;
}

async function expectPackError(promise: Promise<unknown>, needle: string): Promise<string> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(PiSkillPackError);
    const message = (err as Error).message;
    expect(message).toContain(needle);
    expect(message).not.toContain(SECRET);
    return message;
  }
  throw new Error("expected PiSkillPackError");
}

function expectCatalogError(text: string, needle: string): void {
  try {
    parsePiSkillPackCatalog(text);
  } catch (err) {
    expect(err).toBeInstanceOf(PiSkillPackError);
    const message = (err as Error).message;
    expect(message).toContain(needle);
    expect(message).not.toContain(SECRET);
    return;
  }
  throw new Error("expected PiSkillPackError");
}

async function loadSingle(
  catalog: string,
  opts: { owner?: string; repo?: string; role?: "review" | "worker"; forbiddenRoots?: string[] } = {}
): Promise<Awaited<ReturnType<typeof loadPiSkillPacksForRepo>>> {
  return loadPiSkillPacksForRepo({
    file: catalog,
    owner: opts.owner ?? "acme",
    repo: opts.repo ?? "app",
    ...(opts.role ? { role: opts.role } : {}),
    forbiddenRoots: opts.forbiddenRoots ?? [],
  });
}

describe("pi skill pack catalog", () => {
  test("unset or blank catalog leaves reviews unchanged without filesystem reads", async () => {
    expect(await loadPiSkillPacksForRepo({ file: undefined, owner: "a", repo: "b" })).toEqual([]);
    expect(await loadPiSkillPacksForRepo({ file: "  ", owner: "a", repo: "b" })).toEqual([]);
  });

  test("relative, missing, directory, and malformed catalogs fail safely", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      await expectPackError(loadSingle("relative/catalog.json"), "catalog path must be absolute");
      await expectPackError(loadSingle(join(root!, "missing.json")), "catalog unreadable");
      await expectPackError(loadSingle(root!), "catalog unreadable");
      const bad = join(root!, "bad.json");
      await writeFile(bad, `{ not json ${SECRET}`);
      const message = await expectPackError(loadSingle(bad), "invalid JSON");
      expect(message).not.toContain("not json");
    });
  });

  test("every malformed catalog shape and entry rule fails", () => {
    const good = entryJson({ mount: "/mnt/pack-a", digest: "sha256:" + "a".repeat(64) });
    const cat = (value: unknown) => JSON.stringify(value);
    expectCatalogError("[]", "invalid catalog");
    expectCatalogError(cat({ packs: [], extra: 1 }), "invalid catalog");
    expectCatalogError(cat({ packs: [] }), "invalid catalog");
    expectCatalogError(cat({ packs: {} }), "invalid catalog");
    expectCatalogError(cat({ packs: ["x"] }), "invalid catalog entry");
    expectCatalogError(cat({ packs: [{ ...good, extra: 1 }] }), "invalid catalog entry");
    const missing = { ...good } as Record<string, unknown>;
    delete missing.digest;
    expectCatalogError(cat({ packs: [missing] }), "invalid catalog entry");
    expectCatalogError(cat({ packs: [{ ...good, name: "Bad Name" }] }), "invalid pack name");
    expectCatalogError(cat({ packs: [{ ...good, name: "../evil" }] }), "invalid pack name");
    expectCatalogError(cat({ packs: [{ ...good, name: "" }] }), "invalid pack name");
    expectCatalogError(cat({ packs: [{ ...good, name: "UPPER" }] }), "invalid pack name");
    expectCatalogError(cat({ packs: [good, { ...good, mount: "/mnt/pack-b" }] }), "duplicate pack name");
    expectCatalogError(cat({ packs: [{ ...good, mount: "relative/pack" }] }), "mount must be absolute");
    expectCatalogError(cat({ packs: [{ ...good, mount: "" }] }), "mount must be absolute");
    expectCatalogError(cat({ packs: [{ ...good, digest: "abc" }] }), "invalid digest");
    expectCatalogError(cat({ packs: [{ ...good, digest: "sha512:" + "a".repeat(64) }] }), "invalid digest");
    expectCatalogError(cat({ packs: [{ ...good, digest: "g".repeat(64) }] }), "invalid digest");
    expectCatalogError(cat({ packs: [{ ...good, roles: [] }] }), "review");
    expectCatalogError(cat({ packs: [{ ...good, roles: ["admin"] }] }), "review");
    expectCatalogError(cat({ packs: [{ ...good, roles: ["review", "review"] }] }), "review");
    expectCatalogError(cat({ packs: [{ ...good, roles: "review" }] }), "review");
    expect(parsePiSkillPackCatalog(cat({ packs: [{ ...good, roles: ["worker"] }] }))[0]?.roles).toEqual(["worker"]);
    expect(parsePiSkillPackCatalog(cat({ packs: [{ ...good, roles: ["review", "worker"] }] }))[0]?.roles).toEqual([
      "review",
      "worker",
    ]);
    expectCatalogError(cat({ packs: [{ ...good, repos: [] }] }), "exact");
    expectCatalogError(cat({ packs: [{ ...good, repos: ["acme/*"] }] }), "exact");
    expectCatalogError(cat({ packs: [{ ...good, repos: ["*"] }] }), "exact");
    expectCatalogError(cat({ packs: [{ ...good, repos: ["acme"] }] }), "exact");
    expectCatalogError(cat({ packs: [{ ...good, repos: ["acme/app/extra"] }] }), "exact");
    expectCatalogError(cat({ packs: [{ ...good, repos: ["acme/app", "ACME/APP"] }] }), "exact");
    expectCatalogError(cat({ packs: [{ ...good, repos: ["acme/app", ""] }] }), "exact");
    expectCatalogError(cat({ packs: [{ ...good, repos: ["/app"] }] }), "exact");
    expectCatalogError(
      cat({ packs: [good, { ...good, name: "other", mount: "/mnt/pack-a/nested" }] }),
      "overlapping mounts"
    );
    expectCatalogError(cat({ packs: [good, { ...good, name: "other" }] }), "overlapping mounts");
  });

  test("bare and uppercase digests normalize to sha256 lowercase", () => {
    const hex = "AB".repeat(32);
    const [bare] = parsePiSkillPackCatalog(
      JSON.stringify({ packs: [entryJson({ mount: "/mnt/pack-a", digest: hex })] })
    );
    expect(bare?.digest).toBe(`sha256:${"ab".repeat(32)}`);
  });
});

describe("pi skill pack loading", () => {
  test("valid pack loads with listing, all files keyed by relative path", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const mount = join(root!, "pack");
      const files = standardFiles();
      await writeTree(mount, files);
      const catalog = await writeCatalog(root!, [entryJson({ mount, digest: digestOf(files) })]);
      const packs = await loadSingle(catalog);
      expect(packs).toHaveLength(1);
      expect(packs[0]?.name).toBe("approved");
      expect(packs[0]?.digest).toBe(digestOf(files));
      expect(packs[0]?.skills).toEqual([
        {
          name: "approved-review",
          description: "Approved review guidance for acme/app",
          filePath: join(mount, "skills/approved-review/SKILL.md"),
          baseDir: join(mount, "skills/approved-review"),
        },
      ]);
      expect(packs[0]?.files.get("skills/approved-review/references/checklist.md")).toBe("REFERENCE-BODY\n");
      expect(packs[0]?.files.get("plugin.json")).toContain("approved-guidance");
      // No match: nothing inspected, even though the mount exists.
      expect(await loadSingle(catalog, { repo: "other" })).toEqual([]);
    });
  });

  test("roles select review and worker packs independently, including dual-role packs", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const files = standardFiles();
      const reviewMount = join(root!, "review-pack");
      const workerMount = join(root!, "worker-pack");
      await writeTree(reviewMount, files);
      await writeTree(workerMount, files);
      const catalog = await writeCatalog(root!, [
        entryJson({ mount: reviewMount, digest: digestOf(files), roles: ["review"] }),
        entryJson({ name: "worker-pack", mount: workerMount, digest: digestOf(files), roles: ["worker"] }),
      ]);
      expect((await loadSingle(catalog)).map((pack) => pack.name)).toEqual(["approved"]);
      expect((await loadSingle(catalog, { role: "review" })).map((pack) => pack.name)).toEqual(["approved"]);
      expect((await loadSingle(catalog, { role: "worker" })).map((pack) => pack.name)).toEqual(["worker-pack"]);

      const dualMount = join(root!, "dual-pack");
      const dualFiles = {
        ...files,
        "skills/approved-review/SKILL.md": skillText("approved-review", "Dual guidance"),
      };
      await writeTree(dualMount, dualFiles);
      const dualCatalog = await writeCatalog(root!, [
        entryJson({ name: "dual", mount: dualMount, digest: digestOf(dualFiles), roles: ["review", "worker"] }),
      ]);
      expect((await loadSingle(dualCatalog, { role: "review" })).map((pack) => pack.name)).toEqual(["dual"]);
      expect((await loadSingle(dualCatalog, { role: "worker" })).map((pack) => pack.name)).toEqual(["dual"]);

      const brokenCatalog = await writeCatalog(root!, [
        entryJson({
          name: "broken-review",
          mount: join(root!, "missing-review"),
          digest: "sha256:" + "a".repeat(64),
          roles: ["review"],
        }),
        entryJson({ name: "worker-ok", mount: workerMount, digest: digestOf(files), roles: ["worker"] }),
      ]);
      expect((await loadSingle(brokenCatalog, { role: "worker" })).map((pack) => pack.name)).toEqual(["worker-ok"]);
      await expectPackError(loadSingle(brokenCatalog, { role: "review" }), "mount missing");
    });
  });

  test("broken unselected mount is harmless and never inspected", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const mount = join(root!, "pack");
      const files = standardFiles();
      await writeTree(mount, files);
      const catalog = await writeCatalog(root!, [
        entryJson({ mount, digest: digestOf(files) }),
        entryJson({
          name: "neighbour",
          mount: join(root!, "does-not-exist"),
          digest: "sha256:" + "b".repeat(64),
          repos: ["acme/other"],
        }),
      ]);
      const packs = await loadSingle(catalog);
      expect(packs.map((pack) => pack.name)).toEqual(["approved"]);
    });
  });

  test("missing selected mount, file mount, and boundary overlaps fail", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const fileMount = join(root!, "a-file");
      await writeFile(fileMount, "x");
      const missing = await writeCatalog(root!, [
        entryJson({ mount: join(root!, "nope"), digest: "sha256:" + "a".repeat(64) }),
      ]);
      await expectPackError(loadSingle(missing), "mount missing");
      const asFile = await writeCatalog(root!, [entryJson({ mount: fileMount, digest: "sha256:" + "a".repeat(64) })]);
      await expectPackError(loadSingle(asFile), "mount is not a directory");
      const files = standardFiles();
      const mount = join(root!, "pack");
      await writeTree(mount, files);
      const catalog = await writeCatalog(root!, [entryJson({ mount, digest: digestOf(files) })]);
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      await expectPackError(loadSingle(catalog, { forbiddenRoots: [mount] }), "mount path not allowed");
      await expectPackError(loadSingle(catalog, { forbiddenRoots: [root!] }), "catalog path not allowed");
      await expectPackError(loadSingle(catalog, { forbiddenRoots: [join(mount, "skills")] }), "mount path not allowed");
      // A checkout elsewhere does not block a valid mount.
      expect(await loadSingle(catalog, { forbiddenRoots: [checkout] })).toHaveLength(1);
    });
  });

  test("catalog inside a checkout or inside a mount fails", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const mount = join(root!, "pack");
      const files = standardFiles();
      await writeTree(mount, files);
      const inside = join(mount, "catalog.json");
      await writeFile(inside, JSON.stringify({ packs: [entryJson({ mount, digest: digestOf(files) })] }));
      await expectPackError(loadSingle(inside), "catalog inside a pack mount");
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const catalog = await writeCatalog(checkout, [entryJson({ mount, digest: digestOf(files) })]);
      await expectPackError(loadSingle(catalog, { forbiddenRoots: [checkout] }), "catalog path not allowed");
    });
  });

  test("digest mismatch, added, removed, and renamed files all fail the pin", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const mount = join(root!, "pack");
      const files = standardFiles();
      const digest = digestOf(files);
      await writeTree(mount, files);
      const catalog = await writeCatalog(root!, [entryJson({ mount, digest })]);
      await writeFile(
        join(mount, "skills/approved-review/SKILL.md"),
        skillText("approved-review", "Approved review guidance for acme/app", "CHANGED-BYTE\n")
      );
      await expectPackError(loadSingle(catalog), "digest mismatch");
      // Fresh content with the original pin still fails after an add.
      await writeTree(mount, files);
      await writeFile(join(mount, "skills/approved-review/references/extra.md"), "extra\n");
      await expectPackError(loadSingle(catalog), "digest mismatch");
      // Removal and rename change the pin too.
      const { rename } = await import("node:fs/promises");
      await rm(join(mount, "skills/approved-review/references/extra.md"));
      await rename(join(mount, "LICENSE"), join(mount, "LICENSE.bak"));
      await expectPackError(loadSingle(catalog), "approved");
      await rm(join(mount, "LICENSE.bak"));
      await writeTree(mount, files);
      expect((await loadSingle(catalog))[0]?.digest).toBe(digest);
    });
  });

  test("duplicate selected skill names across packs fail naming the second pack", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const mountA = join(root!, "pack-a");
      const mountB = join(root!, "pack-b");
      const files = standardFiles();
      await writeTree(mountA, files);
      await writeTree(mountB, files);
      const catalog = await writeCatalog(root!, [
        entryJson({ mount: mountA, digest: digestOf(files) }),
        entryJson({ name: "second", mount: mountB, digest: digestOf(files) }),
      ]);
      const message = await expectPackError(loadSingle(catalog), "duplicate skill name");
      expect(message).toContain("second");
    });
  });
});

describe("pi skill pack contents", () => {
  let packCounter = 0;
  async function loadWith(
    root: string,
    files: Record<string, string | Buffer>,
    opts: { digest?: string; extra?: (mount: string) => Promise<void> } = {}
  ): Promise<Awaited<ReturnType<typeof loadPiSkillPacksForRepo>>> {
    packCounter += 1;
    const mount = join(root, `pack-${packCounter}`);
    await writeTree(mount, files);
    if (opts.extra) await opts.extra(mount);
    const catalog = await writeCatalog(root, [entryJson({ mount, digest: opts.digest ?? digestOf(files) })]);
    return loadSingle(catalog);
  }

  test("missing and invalid plugin.json manifests fail", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const noManifest = standardFiles();
      delete noManifest["plugin.json"];
      await expectPackError(loadWith(root!, noManifest), "missing plugin.json");
      const invalidJson = { ...standardFiles(), "plugin.json": `{oops ${SECRET}` };
      await expectPackError(loadWith(root!, invalidJson), "invalid plugin.json");
      const variants: Array<Record<string, unknown>> = [
        { ...PLUGIN, name: "" },
        { ...PLUGIN, name: "bad name" },
        { ...PLUGIN, version: "1.2" },
        { ...PLUGIN, version: "latest" },
        { ...PLUGIN, description: " " },
        { ...PLUGIN, $schema: "https://example.invalid/schema.json" },
        { ...PLUGIN, hooks: { SessionStart: [] } },
        { ...PLUGIN, mcpServers: {} },
        { ...PLUGIN, scripts: ["x"] },
        { ...PLUGIN, unknownKey: true },
        { ...PLUGIN, author: { email: "a@b" } },
        { ...PLUGIN, license: "" },
        { ...PLUGIN, keywords: ["ok", ""] },
        { ...PLUGIN, skills: "./elsewhere" },
        { ...PLUGIN, skills: ["./skills/missing-skill"] },
        { ...PLUGIN, skills: [] },
      ];
      for (const manifest of variants) {
        const files = { ...standardFiles(), "plugin.json": `${JSON.stringify(manifest)}\n` };
        const message = await expectPackError(loadWith(root!, files), "invalid plugin.json");
        expect(message).not.toContain(SECRET);
      }
    });
  });

  test("scripts, hooks, MCP, stray files, and stray directories fail", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const rejects: Array<Record<string, string>> = [
        { "evil.sh": "echo hi\n" },
        { "hooks/hooks.json": "{}\n" },
        { ".mcp.json": "{}\n" },
        { "README.md": "# root readme\n" },
        { "LICENSE.md": "# license\n" },
        { "skills/approved-review/run.ts": "export {}\n" },
        { "skills/loose.md": "loose\n" },
        { "skills/approved-review/data.json": "{}\n" },
        { "notes/todo.md": "todo\n" },
      ];
      for (const extra of rejects) {
        await expectPackError(loadWith(root!, { ...standardFiles(), ...extra }), "approved");
      }
      // An empty unexpected directory fails too.
      await expectPackError(
        loadWith(root!, standardFiles(), {
          extra: async (mount) => {
            await mkdir(join(mount, "scripts"), { recursive: true });
          },
        }),
        "unexpected pack directory"
      );
    });
  });

  test("skill frontmatter rules fail closed", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const variants: Array<{ text: string; needle: string }> = [
        { text: "# no frontmatter\n", needle: "invalid skill frontmatter" },
        { text: "---\nname: approved-review\ndescription: x\n", needle: "invalid skill frontmatter" },
        { text: skillText("other-name", "Approved"), needle: "skill name mismatch" },
        { text: `---\nname: approved-review\ndescription: "  "\n---\nbody\n`, needle: "missing skill description" },
        {
          text: `---\nname: approved-review\ndescription: ok\ndisable-model-invocation: true\n---\nbody\n`,
          needle: "model invocation disabled",
        },
        {
          text: `---\nname: approved-review\ndescription: ok\ndisable-model-invocation: True\n---\nbody\n`,
          needle: "model invocation disabled",
        },
        {
          text: `---\nname: approved-review\nname: approved-review\ndescription: ok\n---\nbody\n`,
          needle: "invalid skill frontmatter",
        },
      ];
      for (const variant of variants) {
        const files = { ...standardFiles(), "skills/approved-review/SKILL.md": variant.text };
        await expectPackError(loadWith(root!, files), variant.needle);
      }
      // Quoted descriptions load.
      const quoted = {
        ...standardFiles(),
        "skills/approved-review/SKILL.md": `---\nname: approved-review\ndescription: "Quoted: with colon"\n---\nbody\n`,
      };
      const packs = await loadWith(root!, quoted);
      expect(packs[0]?.skills[0]?.description).toBe("Quoted: with colon");
      // disable-model-invocation: false is fine.
      const enabled = {
        ...standardFiles(),
        "skills/approved-review/SKILL.md": `---\nname: approved-review\ndescription: ok\ndisable-model-invocation: false\n---\nbody\n`,
      };
      expect(await loadWith(root!, enabled)).toHaveLength(1);
    });
  });

  test("missing SKILL.md, no skills, and empty skill directories fail", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const noSkill = standardFiles();
      delete noSkill["skills/approved-review/SKILL.md"];
      await expectPackError(loadWith(root!, noSkill), "missing SKILL.md");
      const onlyPlugin: Record<string, string> = { "plugin.json": `${JSON.stringify(PLUGIN)}\n` };
      await expectPackError(loadWith(root!, onlyPlugin), "no skills in pack");
    });
  });

  test("invalid UTF-8 and the 8000/8001 markdown boundary fail", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const badUtf8 = {
        ...standardFiles(),
        "skills/approved-review/references/checklist.md": Buffer.from([0xff, 0xfe]),
      };
      await expectPackError(loadWith(root!, badUtf8), "invalid UTF-8");
      const badLicense = { ...standardFiles(), LICENSE: Buffer.from([0x80, 0x81]) };
      await expectPackError(loadWith(root!, badLicense), "invalid UTF-8");
      const skeleton = skillText("approved-review", "d", "");
      const pad = (total: number) => skeleton + "x".repeat(total - skeleton.length);
      const atLimit = {
        ...standardFiles(),
        "skills/approved-review/SKILL.md": pad(PI_SKILL_PACK_MAX_MARKDOWN_UNITS),
      };
      expect(pad(PI_SKILL_PACK_MAX_MARKDOWN_UNITS)).toHaveLength(PI_SKILL_PACK_MAX_MARKDOWN_UNITS);
      expect(await loadWith(root!, atLimit)).toHaveLength(1);
      const overLimit = { ...standardFiles(), "skills/approved-review/SKILL.md": pad(8001) };
      await expectPackError(loadWith(root!, overLimit), "markdown too large");
      const refOver = {
        ...standardFiles(),
        "skills/approved-review/references/checklist.md": "y".repeat(8001),
      };
      await expectPackError(loadWith(root!, refOver), "markdown too large");
    });
  });

  test("escaping, broken, cyclic, duplicate, and non-regular links fail", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const outside = join(root!, "outside.md");
      await writeFile(outside, "OUTSIDE\n");
      const escaping = standardFiles();
      await expectPackError(
        loadWith(root!, escaping, {
          extra: async (mount) => {
            await symlink(outside, join(mount, "skills/approved-review/references/escape.md"));
          },
        }),
        "escapes mount"
      );
      await expectPackError(
        loadWith(root!, standardFiles(), {
          extra: async (mount) => {
            await symlink(join(mount, "nowhere.md"), join(mount, "skills/approved-review/references/broken.md"));
          },
        }),
        "broken pack link"
      );
      await expectPackError(
        loadWith(root!, standardFiles(), {
          extra: async (mount) => {
            await symlink(join(mount, "skills"), join(mount, "skills/approved-review/loop"));
          },
        }),
        "cyclic pack link"
      );
      await expectPackError(
        loadWith(root!, standardFiles(), {
          extra: async (mount) => {
            await symlink(join(mount, "skills/approved-review"), join(mount, "skills/alias"));
          },
        }),
        "cyclic pack link"
      );
      await expectPackError(
        loadWith(root!, standardFiles(), {
          extra: async (mount) => {
            const made = spawnSync("mkfifo", [join(mount, "skills/approved-review/references/fifo.md")]);
            if (made.status !== 0) throw new Error("mkfifo unavailable");
          },
        }),
        "non-regular pack content"
      );
    });
  });
});

describe("pi skill pack ConfigMap projections", () => {
  test("plain and projected trees digest identically; rotation repoints the same logic", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const files = standardFiles();
      const mount = join(root!, "pack");
      const stamp = "..2026_01_01_00_00_00.111111111";
      await writeTree(join(mount, stamp), files);
      await symlink(stamp, join(mount, "..data"));
      await symlink(join("..data", "plugin.json"), join(mount, "plugin.json"));
      await symlink(join("..data", "LICENSE"), join(mount, "LICENSE"));
      await symlink(join("..data", "skills"), join(mount, "skills"));
      const digest = digestOf(files);
      const catalog = await writeCatalog(root!, [entryJson({ mount, digest })]);
      const packs = await loadSingle(catalog);
      expect(packs).toHaveLength(1);
      expect(packs[0]?.digest).toBe(digest);
      expect(packs[0]?.files.get("skills/approved-review/SKILL.md")).toContain("APPROVED-BODY");
      expect(packs[0]?.files.get("skills/approved-review/references/checklist.md")).toBe("REFERENCE-BODY\n");

      // Rotation: a new timestamp tree behind a flipped `..data` link loads
      // under its own pin and serves the new bytes; the old pin now fails.
      const rotated = {
        ...files,
        "skills/approved-review/SKILL.md": skillText(
          "approved-review",
          "Approved review guidance for acme/app",
          "ROTATED-BODY\n"
        ),
      };
      const newStamp = "..2026_02_02_00_00_00.222222222";
      await writeTree(join(mount, newStamp), rotated);
      await rm(join(mount, "..data"));
      await symlink(newStamp, join(mount, "..data"));
      await expectPackError(loadSingle(catalog), "digest mismatch");
      const catalog2 = await writeCatalog(root!, [entryJson({ mount, digest: digestOf(rotated) })]);
      // writeCatalog reused the same path; loadSingle reads catalog2 path (same file).
      const rotatedPacks = await loadSingle(catalog2);
      expect(rotatedPacks[0]?.files.get("skills/approved-review/SKILL.md")).toContain("ROTATED-BODY");
    });
  });

  test("whole-directory ConfigMap links digest like the plain tree", async () => {
    await withTempDirs(["jumi-packs-"], async (root) => {
      const files = standardFiles();
      const mount = join(root!, "pack");
      const stampDir = join(mount, "..2026_03_03_00_00_00.333333333");
      await writeTree(stampDir, files);
      await symlink("..2026_03_03_00_00_00.333333333", join(mount, "..data"));
      await symlink(join("..data", "plugin.json"), join(mount, "plugin.json"));
      await symlink(join("..data", "LICENSE"), join(mount, "LICENSE"));
      await symlink(join("..data", "skills"), join(mount, "skills"));
      const catalog = await writeCatalog(root!, [entryJson({ mount, digest: digestOf(files) })]);
      const packs = await loadSingle(catalog);
      expect(packs[0]?.digest).toBe(digestOf(files));
      expect(packs[0]?.skills).toHaveLength(1);
      expect(await readFile(join(mount, "skills/approved-review/SKILL.md"), "utf8")).toContain("APPROVED-BODY");
    });
  });
});

describe("pi skill pack digest", () => {
  test("adds, removals, and renames change the digest; order does not", () => {
    const base: Record<string, string> = { "b.md": "two", "a.md": "one" };
    const digest = digestOf(base);
    expect(digestOf({ "a.md": "one", "b.md": "two" })).toBe(digest);
    expect(digestOf({ ...base, "c.md": "three" })).not.toBe(digest);
    expect(digestOf({ "a.md": "one" })).not.toBe(digest);
    expect(digestOf({ "a.md": "one", "renamed.md": "two" })).not.toBe(digest);
    expect(digestOf({ "a.md": "one!", "b.md": "two" })).not.toBe(digest);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("length prefixes keep path/content boundaries unambiguous", () => {
    // Same concatenated bytes, different split: digests must differ.
    const left = digestOf({ ab: "c" });
    const right = digestOf({ a: "bc" });
    expect(left).not.toBe(right);
  });
});
