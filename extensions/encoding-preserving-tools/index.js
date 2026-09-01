import { spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import {
  DEFAULT_MAX_BYTES,
  createEditToolDefinition,
  createGrepToolDefinition,
  createReadToolDefinition,
  formatSize,
  getAgentDir,
  truncateHead,
  truncateLine,
} from "@earendil-works/pi-coding-agent";
import { detectAndDecode, encodeText } from "../../lib/encoding.js";
import { createEncodingAwareEditRenderCall } from "../../lib/edit-preview.js";
import { executeEncodingAwareGrep } from "../../lib/grep.js";
import {
  detectSupportedImageMimeType,
  detectSupportedImageMimeTypeFromFile,
} from "../../lib/image-mime.js";

function getExistingRipgrepPath() {
  const managedPath = path.join(
    getAgentDir(),
    "bin",
    process.platform === "win32" ? "rg.exe" : "rg",
  );
  if (existsSync(managedPath)) return managedPath;

  const result = spawnSync("rg", ["--version"], { stdio: "pipe" });
  return result.error ? undefined : "rg";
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
  const previewContext = new AsyncLocalStorage();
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

  // Use a no-write instance of Pi's native edit executor for previews. This
  // keeps matching, validation, line-ending handling, and diff generation in
  // lockstep with execution while decoding through the same codec. encodeText
  // validates that the proposed result can still be represented by the source
  // encoding, but the resulting buffer is intentionally discarded.
  const previewTool = createEditToolDefinition(cwd, {
    operations: {
      async access(path) {
        await access(path, constants.R_OK | constants.W_OK);
      },

      async readFile(path) {
        const decoded = detectAndDecode(await readFile(path), forcedEncoding);
        const context = previewContext.getStore();
        if (!context) throw new Error("Encoding-aware preview context is missing");
        context.encoding = decoded.encoding;
        return Buffer.from(decoded.text, "utf8");
      },

      async writeFile(path, content) {
        const encoding = previewContext.getStore()?.encoding;
        if (!encoding) {
          throw new Error(`Original encoding was not recorded for ${path}`);
        }
        encodeText(content, encoding);
      },
    },
  });

  const renderEditCall = createEncodingAwareEditRenderCall(
    tool.renderCall,
    async (input) => {
      try {
        const result = await previewContext.run(
          {},
          () => previewTool.execute("encoding-aware-edit-preview", input),
        );
        return {
          diff: result.details.diff,
          firstChangedLine: result.details.firstChangedLine,
        };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  pi.registerTool({
    ...tool,
    label: "edit",
    description: `${tool.description}`,
    renderCall: renderEditCall,

    async execute(...args) {
      return editContext.run({}, () => tool.execute(...args));
    },
  });

  const readTool = createReadToolDefinition(cwd, {
    operations: {
      async access(path) {
        await access(path, constants.R_OK);
      },

      async detectImageMimeType(path) {
        return detectSupportedImageMimeTypeFromFile(path);
      },

      async readFile(path) {
        const buffer = await readFile(path);
        if (detectSupportedImageMimeType(buffer)) return buffer;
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
  let ensureRipgrepPromise;

  const ensureRipgrep = async (signal) => {
    const existing = getExistingRipgrepPath();
    if (existing) return existing;

    ensureRipgrepPromise ??= (async () => {
      // ensureTool() is intentionally internal to Pi. Calling the native grep
      // executor with a missing path reaches its native ensure/download path
      // before path validation, without performing a search.
      const probePath = path.join(
        cwd,
        `.pi-tools-overwrite-rg-probe-${process.pid}-${Date.now()}`,
      );
      try {
        await grepTool.execute(
          "pi-tools-overwrite-ensure-rg",
          { pattern: "", path: probePath, literal: true, limit: 1 },
          signal,
          undefined,
          undefined,
        );
      } catch {
        // The missing probe path is expected. Any ensure failure is reflected
        // by the second path lookup below and the native-compatible error.
      }
      return getExistingRipgrepPath();
    })();

    const resolved = await ensureRipgrepPromise;
    if (!resolved) ensureRipgrepPromise = undefined;
    return resolved;
  };

  pi.registerTool({
    ...grepTool,
    label: "grep",
    description: `${grepTool.description}`,

    async execute(_toolCallId, params, signal) {
      return executeEncodingAwareGrep(params, {
        cwd,
        forcedEncoding,
        signal,
        ensureRipgrep,
        native: {
          DEFAULT_MAX_BYTES,
          formatSize,
          truncateHead,
          truncateLine,
        },
      });
    },
  });
}
