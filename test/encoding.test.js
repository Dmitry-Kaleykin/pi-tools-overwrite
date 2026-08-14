import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeWindows1251,
  detectAndDecode,
  encodeText,
  encodeWindows1251,
} from "../lib/encoding.js";

test("Windows-1251 text round-trips exactly", () => {
  const text = "Привет, мир! Ёж — № 1. €\r\n";
  const encoded = encodeWindows1251(text);

  assert.equal(decodeWindows1251(encoded), text);
  assert.deepEqual(encodeWindows1251(decodeWindows1251(encoded)), encoded);
});

test("all 256 Windows-1251 byte values round-trip", () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  assert.deepEqual(encodeWindows1251(decodeWindows1251(bytes)), bytes);
});

test("invalid UTF-8 is automatically treated as Windows-1251", () => {
  const source = encodeWindows1251("ключ=значение\r\n");
  const decoded = detectAndDecode(source);

  assert.equal(decoded.encoding, "windows-1251");
  assert.equal(decoded.text, "ключ=значение\r\n");
  assert.deepEqual(encodeText(decoded.text, decoded.encoding), source);
});

test("valid UTF-8 remains UTF-8", () => {
  const source = Buffer.from("ключ=значение\n", "utf8");
  const decoded = detectAndDecode(source);

  assert.equal(decoded.encoding, "utf8");
  assert.deepEqual(encodeText(decoded.text, decoded.encoding), source);
});

test("BOM-bearing Unicode encodings retain their BOM", () => {
  const samples = [
    Buffer.from("\ufeffhello\r\n", "utf8"),
    Buffer.from("\ufeffпривет\r\n", "utf16le"),
    Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]),
  ];

  for (const source of samples) {
    const decoded = detectAndDecode(source);
    assert.deepEqual(encodeText(decoded.text, decoded.encoding), source);
  }
});

test("BOM-less UTF-16 is detected before its bytes are mistaken for UTF-8", () => {
  const littleEndian = Buffer.from("привет\r\n", "utf16le");
  const bigEndian = Buffer.allocUnsafe(littleEndian.length);
  for (let index = 0; index < littleEndian.length; index += 2) {
    bigEndian[index] = littleEndian[index + 1];
    bigEndian[index + 1] = littleEndian[index];
  }

  for (const [source, encoding] of [
    [littleEndian, "utf16le"],
    [bigEndian, "utf16be"],
  ]) {
    const decoded = detectAndDecode(source);
    assert.equal(decoded.encoding, encoding);
    assert.equal(decoded.text, "привет\r\n");
    assert.deepEqual(encodeText(decoded.text, decoded.encoding), source);
  }
});

test("forced Windows-1251 handles otherwise ambiguous ASCII files", () => {
  const decoded = detectAndDecode(Buffer.from("name=value\r\n", "ascii"), "windows-1251");
  assert.equal(decoded.encoding, "windows-1251");

  const changed = decoded.text.replace("value", "значение");
  assert.equal(decodeWindows1251(encodeText(changed, decoded.encoding)), changed);
});

test("unrepresentable characters fail before a file can be rewritten", () => {
  assert.throws(
    () => encodeWindows1251("emoji: 😀"),
    /Cannot encode.*Windows-1251/,
  );
});

test("binary input is not guessed to be Windows-1251", () => {
  assert.throws(
    () => detectAndDecode(Buffer.from([0x89, 0x00, 0x01, 0x02, 0xff])),
    /binary file/,
  );
});
