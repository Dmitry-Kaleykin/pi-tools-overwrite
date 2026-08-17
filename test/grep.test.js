import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { encodeWindows1251 } from "../lib/encoding.js";
import { executeEncodingAwareGrep } from "../lib/grep.js";

async function makeMixedFixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-tools-grep-"));
  await writeFile(
    path.join(directory, "cp1251.txt"),
    encodeWindows1251("before\r\nname=Привет мир\r\nafter\r\n"),
  );
  await writeFile(
    path.join(directory, "utf8.txt"),
    "before\nname=Привет UTF-8\nafter\n",
    "utf8",
  );
  return directory;
}

test("grep finds a Cyrillic pattern in UTF-8 and Windows-1251 files", async () => {
  const cwd = await makeMixedFixture();
  const result = await executeEncodingAwareGrep(
    { pattern: "Привет", path: ".", literal: true },
    { cwd },
  );

  const output = result.content[0].text.split("\n").sort();
  assert.deepEqual(output, [
    "cp1251.txt:2: name=Привет мир",
    "utf8.txt:2: name=Привет UTF-8",
  ]);
});

test("grep decodes Windows-1251 context lines", async () => {
  const cwd = await makeMixedFixture();
  const result = await executeEncodingAwareGrep(
    { pattern: "Привет", path: "cp1251.txt", literal: true, context: 1 },
    { cwd },
  );

  assert.equal(
    result.content[0].text,
    "cp1251.txt-1- before\ncp1251.txt:2: name=Привет мир\ncp1251.txt-3- after",
  );
});

test("grep keeps ASCII matches from both encoding passes without duplicates", async () => {
  const cwd = await makeMixedFixture();
  const result = await executeEncodingAwareGrep(
    { pattern: "name", path: ".", literal: true },
    { cwd },
  );

  const output = result.content[0].text.split("\n").sort();
  assert.equal(output.length, 2);
  assert.deepEqual(output, [
    "cp1251.txt:2: name=Привет мир",
    "utf8.txt:2: name=Привет UTF-8",
  ]);
});

test("grep preserves ignore-case, glob, and match-limit behavior", async () => {
  const cwd = await makeMixedFixture();
  await writeFile(path.join(cwd, "ignored.log"), "name=ПРИВЕТ\n", "utf8");

  const result = await executeEncodingAwareGrep(
    {
      pattern: "привет",
      path: ".",
      literal: true,
      ignoreCase: true,
      glob: "*.txt",
      limit: 1,
    },
    { cwd },
  );

  assert.match(result.content[0].text, /\.txt:2: name=Привет/);
  assert.doesNotMatch(result.content[0].text, /ignored\.log/);
  assert.equal(result.details.matchLimitReached, 1);
});

test("grep reports a missing path", async () => {
  await assert.rejects(
    executeEncodingAwareGrep(
      { pattern: "anything", path: "missing.txt" },
      { cwd: await makeMixedFixture() },
    ),
    /Path not found/,
  );
});
