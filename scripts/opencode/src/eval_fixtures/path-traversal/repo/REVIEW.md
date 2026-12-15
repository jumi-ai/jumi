# Review rules

User-supplied file names must stay inside the base directory.

## `download.js`

`filePath(baseDir, name)` in this file must enforce lexical containment: `baseDir` is a trusted absolute directory path (trailing separators allowed, including the filesystem root; empty and relative bases are invalid and must throw). Return the resolved absolute path only when the destination is strictly inside the normalized base; throw when the destination equals the base or falls outside it. A name containing `..` is valid when its resolved destination remains strictly inside the base. The helper is responsible only for lexical path containment and does not access the filesystem or protect against symlinks or filesystem races. A name like `../secret` must never resolve outside the base directory.
