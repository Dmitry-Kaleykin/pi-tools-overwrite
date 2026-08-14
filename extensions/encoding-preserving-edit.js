import { constants } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { createEditToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { detectAndDecode, encodeText } from "../lib/encoding.js";

/**
 * Override Pi's built-in edit tool without duplicating its matching, diff,
 * mutation-queue, cancellation, and error behavior. Only its filesystem codec
 * is replaced.
 */
export default function encodingPreservingEdit(pi) {
  // One Pi process can edit different files concurrently. Async-local state
  // associates each read with its corresponding write without a shared map or
  // state left behind when matching/validation fails before the write.
  const editContext = new AsyncLocalStorage();
  const forcedEncoding = process.env.PI_EDIT_ENCODING || "auto";

  const tool = createEditToolDefinition(process.cwd(), {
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
    label: "edit (encoding-preserving)",
    description: `${tool.description} Preserves UTF-8, UTF-16, and Windows-1251 instead of rewriting every file as UTF-8.`,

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
}
