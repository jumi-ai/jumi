import path from "node:path";

export function filePath(baseDir, name) {
  if (typeof baseDir !== "string" || baseDir.length === 0 || !path.isAbsolute(baseDir)) {
    throw new Error("invalid base directory");
  }
  const normalizedBase = path.normalize(baseDir);
  const resolved = path.resolve(normalizedBase, name);
  const relative = path.relative(normalizedBase, resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("unsafe path");
  }
  return resolved;
}
