const WINDOWS_1251_SPECIAL = [
  0x0402, 0x0403, 0x201a, 0x0453, 0x201e, 0x2026, 0x2020, 0x2021,
  0x20ac, 0x2030, 0x0409, 0x2039, 0x040a, 0x040c, 0x040b, 0x040f,
  0x0452, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  // 0x98 is undefined in Windows-1251. A private-use code point lets an
  // untouched byte make a lossless round trip instead of becoming U+FFFD.
  0xe098, 0x2122, 0x0459, 0x203a, 0x045a, 0x045c, 0x045b, 0x045f,
  0x00a0, 0x040e, 0x045e, 0x0408, 0x00a4, 0x0490, 0x00a6, 0x00a7,
  0x0401, 0x00a9, 0x0404, 0x00ab, 0x00ac, 0x00ad, 0x00ae, 0x0407,
  0x00b0, 0x00b1, 0x0406, 0x0456, 0x0491, 0x00b5, 0x00b6, 0x00b7,
  0x0451, 0x2116, 0x0454, 0x00bb, 0x0458, 0x0405, 0x0455, 0x0457,
];

const WINDOWS_1251_ENCODE = new Map(
  WINDOWS_1251_SPECIAL.map((codePoint, index) => [codePoint, index + 0x80]),
);

export function decodeWindows1251(buffer) {
  let result = "";

  for (const byte of buffer) {
    if (byte < 0x80) {
      result += String.fromCodePoint(byte);
    } else if (byte >= 0xc0) {
      result += String.fromCodePoint(0x0410 + byte - 0xc0);
    } else {
      result += String.fromCodePoint(WINDOWS_1251_SPECIAL[byte - 0x80]);
    }
  }

  return result;
}

export function encodeWindows1251(text) {
  const bytes = [];

  for (const character of text) {
    const codePoint = character.codePointAt(0);
    let byte;

    if (codePoint < 0x80) {
      byte = codePoint;
    } else if (codePoint >= 0x0410 && codePoint <= 0x044f) {
      byte = 0xc0 + codePoint - 0x0410;
    } else {
      byte = WINDOWS_1251_ENCODE.get(codePoint);
    }

    if (byte === undefined) {
      const printable = JSON.stringify(character);
      throw new Error(
        `Cannot encode ${printable} (U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}) as Windows-1251`,
      );
    }

    bytes.push(byte);
  }

  return Buffer.from(bytes);
}

function isValidUtf8(buffer) {
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function looksLikeUtf16(buffer, littleEndian) {
  if (buffer.length < 4 || buffer.length % 2 !== 0) return false;

  let likelyHighBytes = 0;
  let unlikelyHighBytes = 0;
  const pairs = Math.min(buffer.length / 2, 4096);

  for (let index = 0; index < pairs; index += 1) {
    const highByte = buffer[index * 2 + (littleEndian ? 1 : 0)];
    if (highByte === 0x00 || highByte === 0x04) likelyHighBytes += 1;
    else if (highByte > 0x10) unlikelyHighBytes += 1;
  }

  return likelyHighBytes / pairs >= 0.6 && unlikelyHighBytes / pairs <= 0.05;
}

function swapUtf16Bytes(buffer) {
  const swapped = Buffer.allocUnsafe(buffer.length);
  for (let index = 0; index < buffer.length; index += 2) {
    swapped[index] = buffer[index + 1];
    swapped[index + 1] = buffer[index];
  }
  return swapped;
}

function assertTextFile(text) {
  let controls = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint === 0 || (codePoint < 0x20 && !"\t\n\r".includes(character))) {
      controls += 1;
    }
  }

  if (text.length > 0 && controls / text.length > 0.01) {
    throw new Error("Refusing to treat a binary file as Windows-1251 text");
  }
}

export function detectAndDecode(buffer, forcedEncoding = "auto") {
  const requested = forcedEncoding.toLowerCase().replaceAll("_", "-");
  if (!["auto", "windows-1251", "cp1251"].includes(requested)) {
    throw new Error(
      `Unsupported PI_EDIT_ENCODING=${JSON.stringify(forcedEncoding)}; use auto or windows-1251`,
    );
  }

  // A BOM is authoritative even when Windows-1251 is explicitly requested.
  if (buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    return { encoding: "utf8-bom", text: buffer.toString("utf8") };
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) {
    return { encoding: "utf16le", text: buffer.toString("utf16le") };
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    return { encoding: "utf16be", text: swapUtf16Bytes(buffer).toString("utf16le") };
  }

  if (requested !== "auto") {
    const text = decodeWindows1251(buffer);
    assertTextFile(text);
    return { encoding: "windows-1251", text };
  }

  // BOM-less UTF-16 often consists entirely of byte values that are also
  // technically valid UTF-8 (notably NUL and 0x04 for Cyrillic), so run this
  // structural check before UTF-8 validation.
  if (looksLikeUtf16(buffer, true)) {
    return { encoding: "utf16le", text: buffer.toString("utf16le") };
  }
  if (looksLikeUtf16(buffer, false)) {
    return { encoding: "utf16be", text: swapUtf16Bytes(buffer).toString("utf16le") };
  }

  if (isValidUtf8(buffer)) {
    return { encoding: "utf8", text: buffer.toString("utf8") };
  }

  const text = decodeWindows1251(buffer);
  assertTextFile(text);
  return { encoding: "windows-1251", text };
}

export function encodeText(text, encoding) {
  switch (encoding) {
    case "utf8":
    case "utf8-bom":
      return Buffer.from(text, "utf8");
    case "utf16le":
      return Buffer.from(text, "utf16le");
    case "utf16be":
      return swapUtf16Bytes(Buffer.from(text, "utf16le"));
    case "windows-1251":
      return encodeWindows1251(text);
    default:
      throw new Error(`Unsupported output encoding: ${encoding}`);
  }
}
