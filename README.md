# pi-tools-overwrite

A Pi extension that makes the built-in `read`, `grep`, and `edit` tools aware
of the file's original encoding. It is aimed primarily at Windows-1251 projects.

Pi's standard editor reads a `Buffer` as UTF-8 and writes the result as UTF-8.
That can recode a Windows-1251 file even when the requested replacement itself
is plain ASCII. This extension inserts an encoding-aware filesystem layer while
reusing Pi's own exact matching, multi-edit validation, diff rendering,
line-ending preservation, mutation queue, and cancellation behavior. The read
override decodes text before Pi displays it, while grep performs separate UTF
and Windows-1251 ripgrep passes so Cyrillic patterns work in either encoding.
The edit call preview runs the same native edit executor in no-write mode over
the decoded file, so preview diagnostics and execution use identical matching
and encoding validation.

The overrides are based on Pi 0.84.2. They reuse Pi's native schemas,
descriptions, renderers, edit engine, read engine, grep truncation helpers, and
managed ripgrep installation. The grep executor follows the native control flow
and adds only encoding classification plus a filtered Windows-1251 pass.

## Supported behavior

- Valid UTF-8 remains UTF-8.
- UTF-8, UTF-16LE, and UTF-16BE BOMs are retained.
- Non-UTF-8 text automatically falls back to Windows-1251.
- Characters that Windows-1251 cannot represent cause the edit to fail rather
  than silently changing or corrupting the file.
- Edit previews decode with the same codec as execution and never write files.
- Binary-looking files are rejected.

## Use it

Run Pi with the extension directly from this checkout:

```sh
pi --extension ./extensions/encoding-preserving-tools/index.js
```

Or install the package for the current project:

```sh
pi install -l /absolute/path/to/pi-tools-overwrite
```

For this checkout, that command is:

```sh
pi install -l /Users/donais/Documents/Projects/pi-tools-overwrite
```

Pi asks you to trust project-local packages before loading them. On startup it
will also warn that the extension intentionally replaces the built-in `read`,
`grep`, and `edit` tools.

## ASCII-only Windows-1251 files

An all-ASCII file has the same bytes in UTF-8 and Windows-1251, so its intended
encoding cannot be detected. If Pi may add Cyrillic text to such files, force
Windows-1251 for every BOM-less file in that Pi process:

```sh
PI_EDIT_ENCODING=windows-1251 pi --extension ./extensions/encoding-preserving-tools/index.js
```

A BOM still wins over the environment setting. The only accepted values are
`auto` (the default), `windows-1251`, and `cp1251`.

## Verify

No npm install is required for tests or normal Pi loading because Pi supplies
the extension peer packages:

```sh
npm test
npm run check
```

The extension does not change shell command output. Commands such as `sed` and
shell `grep` still need an explicit conversion when they print Windows-1251:

```sh
iconv -f WINDOWS-1251 -t UTF-8 file.txt | sed -n '1,120p'
```

Pi's `write` tool also remains unchanged and creates or overwrites files as
UTF-8.
