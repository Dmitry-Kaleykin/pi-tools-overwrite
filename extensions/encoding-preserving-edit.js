import { constants } from "node:fs";
import { access, open, readFile, writeFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createEditToolDefinition,
  createGrepToolDefinition,
  createReadToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { detectAndDecode, encodeText } from "../lib/encoding.js";
import { executeEncodingAwareGrep } from "../lib/grep.js";

function detectImageMimeType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  const ascii = buffer.toString("ascii");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
  if (ascii.startsWith("BM")) return "image/bmp";
  return undefined;
}

async function detectImageMimeTypeFromFile(path) {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return detectImageMimeType(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/**
 * Override Pi's built-in edit tool without duplicating its matching, diff,
 * mutation-queue, cancellation, and error behavior. Only its filesystem codec
 * is replaced.
 */
export default function encodingPreservingTools(pi) {
  // One Pi process can edit different files concurrently. Async-local state
  // associates each read with its corresponding write without a shared map or
  // state left behind when matching/validation fails before the write.
  const editContext = new AsyncLocalStorage();
  const forcedEncoding = process.env.PI_EDIT_ENCODING || "auto";

  const cwd = process.cwd();
  const tool = createEditToolDefinition(cwd, {
    operations: {
      async access(path) {
        await access(path, constants.R_OK | constants.W_OK);
      },

      async readFile(path) {
        const decoded = detectAndDecode(await readFile(path), forcedEncoding);
        const context = editContext.getStore();
        if (!context) throw new Error("Encoding-aware edit context is missing");
        context.encoding = decoded.encoding;

        // Pi's editor operates on UTF-8 internally. It will retain any BOM and
        // line-ending style, then hand the resulting text to writeFile below.
        return Buffer.from(decoded.text, "utf8");
      },

      async writeFile(path, content) {
        const encoding = editContext.getStore()?.encoding;
        if (!encoding) {
          throw new Error(`Original encoding was not recorded for ${path}`);
        }
        await writeFile(path, encodeText(content, encoding));
      },
    },
  });

  pi.registerTool({
    ...tool,
    label: "edit",
    description: `${tool.description}`,

    async execute(...args) {
      return editContext.run({}, () => tool.execute(...args));
    },

    // The stock preview reads the file as UTF-8 before execute() gets a chance
    // to decode it. Use a neutral call header; the normal result renderer still
    // presents Pi's real post-edit diff.
    renderCall(args, theme) {
      const path = typeof args?.path === "string" ? args.path : "…";
      return new Text(
        `${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", path)}`,
        0,
        0,
      );
    },
  });

  const readTool = createReadToolDefinition(cwd, {
    operations: {
      async access(path) {
        await access(path, constants.R_OK);
      },

      async detectImageMimeType(path) {
        return detectImageMimeTypeFromFile(path);
      },

      async readFile(path) {
        const buffer = await readFile(path);
        if (detectImageMimeType(buffer)) return buffer;
        return Buffer.from(detectAndDecode(buffer, forcedEncoding).text, "utf8");
      },
    },
  });

  pi.registerTool({
    ...readTool,
    label: "read",
    description: `${readTool.description}`,
  });

  const grepTool = createGrepToolDefinition(cwd);

  pi.registerTool({
    ...grepTool,
    label: "grep",
    description: `${grepTool.description}`,

    async execute(_toolCallId, params, signal) {
      return executeEncodingAwareGrep(params, {
        cwd,
        forcedEncoding,
        signal,
      });
    },
  });
}
