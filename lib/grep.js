import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile as readFileAsync, stat as statAsync } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { detectAndDecode } from "./encoding.js";

const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_BYTES = 50 * 1024;
const GREP_MAX_LINE_LENGTH = 500;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

// These fallbacks are byte-for-byte compatible with Pi's current helpers.
// The extension supplies Pi's exported helpers at runtime so upgrades use the
// host version rather than these test/runtime-independent copies.
function fallbackFormatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function fallbackTruncateLine(line, maxChars = GREP_MAX_LINE_LENGTH) {
  if (line.length <= maxChars) return { text: line, wasTruncated: false };
  return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}

function fallbackTruncateHead(content, options = {}) {
  const maxLines = options.maxLines ?? 2000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf8");
  const lines = content === "" ? [] : content.split("\n");
  if (content.endsWith("\n")) lines.pop();

  if (lines.length <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines: lines.length,
      totalBytes,
      outputLines: lines.length,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  if (Buffer.byteLength(lines[0] ?? "", "utf8") > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      totalLines: lines.length,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      lastLinePartial: false,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const outputLines = [];
  let outputBytes = 0;
  let truncatedBy = "lines";
  for (let index = 0; index < lines.length && index < maxLines; index += 1) {
    const lineBytes = Buffer.byteLength(lines[index], "utf8") + (index > 0 ? 1 : 0);
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    outputLines.push(lines[index]);
    outputBytes += lineBytes;
  }
  if (outputLines.length >= maxLines && outputBytes <= maxBytes) truncatedBy = "lines";
  const result = outputLines.join("\n");
  return {
    content: result,
    truncated: true,
    truncatedBy,
    totalLines: lines.length,
    totalBytes,
    outputLines: outputLines.length,
    outputBytes: Buffer.byteLength(result, "utf8"),
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

function normalizeWindowsShellPath(filePath) {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
    return filePath;
  }
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

function normalizePath(input, options = {}) {
  let normalized = options.trim ? input.trim() : input;
  if (options.normalizeUnicodeSpaces) normalized = normalized.replace(UNICODE_SPACES, " ");
  if (options.stripAtPrefix && normalized.startsWith("@")) normalized = normalized.slice(1);
  if (process.platform === "win32") normalized = normalizeWindowsShellPath(normalized);
  if (options.expandTilde ?? true) {
    if (normalized === "~") return homedir();
    if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
      return path.join(homedir(), normalized.slice(2));
    }
  }
  if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
  return normalized;
}

function resolveToCwd(filePath, cwd) {
  const normalized = normalizePath(filePath, {
    normalizeUnicodeSpaces: true,
    stripAtPrefix: true,
  });
  const normalizedCwd = normalizePath(cwd);
  return path.isAbsolute(normalized)
    ? path.resolve(normalized)
    : path.resolve(normalizedCwd, normalized);
}

function decodeFile(buffer, forcedEncoding) {
  const decoded = detectAndDecode(buffer, forcedEncoding);
  return {
    encoding: decoded.encoding,
    lines: decoded.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n"),
  };
}

function runPass({
  rgPath,
  args,
  encoding,
  acceptsEncoding,
  remaining,
  signal,
  getFile,
}) {
  return new Promise((resolve, reject) => {
    const passArgs = [...args];
    if (encoding) passArgs.splice(4, 0, "--encoding", encoding);

    const child = spawn(rgPath, passArgs, { stdio: ["ignore", "pipe", "pipe"] });
    const rl = createInterface({ input: child.stdout });
    let stderr = "";
    let matchCount = 0;
    let matchLimitReached = false;
    let aborted = false;
    let killedDueToLimit = false;
    let settled = false;
    const matches = [];

    const settle = (fn) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };
    const cleanup = () => {
      rl.close();
      signal?.removeEventListener("abort", onAbort);
    };
    const stopChild = (dueToLimit = false) => {
      if (!child.killed) {
        killedDueToLimit = dueToLimit;
        child.kill();
      }
    };
    const onAbort = () => {
      aborted = true;
      stopChild();
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    rl.on("line", (line) => {
      if (!line.trim() || matchCount >= remaining) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type !== "match") return;

      const filePath = event.data?.path?.text;
      const lineNumber = event.data?.line_number;
      const lineText = event.data?.lines?.text;
      if (!filePath || typeof lineNumber !== "number") return;

      const file = getFile(filePath);
      // If the file cannot be classified, keep native behavior in the default
      // pass. The CP1251 pass must not duplicate an unreadable match.
      if (file ? !acceptsEncoding(file.encoding) : encoding !== undefined) return;

      matchCount += 1;
      matches.push({ filePath, lineNumber, lineText });
      if (matchCount >= remaining) {
        matchLimitReached = true;
        stopChild(true);
      }
    });

    child.on("error", (error) => {
      cleanup();
      settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
    });
    child.on("close", (code) => {
      cleanup();
      if (aborted) {
        settle(() => reject(new Error("Operation aborted")));
        return;
      }
      if (!killedDueToLimit && code !== 0 && code !== 1) {
        const errorMessage = stderr.trim() || `ripgrep exited with code ${code}`;
        settle(() => reject(new Error(errorMessage)));
        return;
      }
      settle(() => resolve({ matches, matchLimitReached }));
    });
  });
}

/**
 * Pi 0.84.2's grep executor with only two functional patches:
 *   1. matching files are decoded before formatting context;
 *   2. a filtered --encoding windows-1251 pass follows the native UTF pass.
 * Schema and rendering continue to come directly from Pi's tool definition.
 */
export async function executeEncodingAwareGrep(
  { pattern, path: searchDir, glob, ignoreCase, literal, context, limit },
  {
    cwd,
    forcedEncoding = "auto",
    signal,
    ensureRipgrep = async () => "rg",
    native = {},
  },
) {
  if (signal?.aborted) throw new Error("Operation aborted");

  const rgPath = await ensureRipgrep(signal);
  if (!rgPath) {
    throw new Error("ripgrep (rg) is not available and could not be downloaded");
  }

  const searchPath = resolveToCwd(searchDir || ".", cwd);
  let isDirectory;
  try {
    isDirectory = (await statAsync(searchPath)).isDirectory();
  } catch {
    throw new Error(`Path not found: ${searchPath}`);
  }

  const contextValue = context && context > 0 ? context : 0;
  const effectiveLimit = Math.max(1, limit ?? DEFAULT_LIMIT);
  const formatPath = (filePath) => {
    if (isDirectory) {
      const relative = path.relative(searchPath, filePath);
      if (relative && !relative.startsWith("..")) return relative.replace(/\\/g, "/");
    }
    return path.basename(filePath);
  };

  const fileCache = new Map();
  const getFile = (filePath) => {
    if (!fileCache.has(filePath)) {
      try {
        fileCache.set(filePath, decodeFile(readFileSync(filePath), forcedEncoding));
      } catch {
        fileCache.set(filePath, null);
      }
    }
    return fileCache.get(filePath);
  };
  const getFileLines = async (filePath) => {
    const cached = getFile(filePath);
    if (cached) return cached.lines;
    try {
      const decoded = decodeFile(await readFileAsync(filePath), forcedEncoding);
      fileCache.set(filePath, decoded);
      return decoded.lines;
    } catch {
      return [];
    }
  };

  const args = ["--json", "--line-number", "--color=never", "--hidden"];
  if (ignoreCase) args.push("--ignore-case");
  if (literal) args.push("--fixed-strings");
  if (glob) args.push("--glob", glob);
  args.push("--", pattern, searchPath);

  const matches = [];
  let matchLimitReached = false;

  const utfPass = await runPass({
    rgPath,
    args,
    acceptsEncoding: (encoding) => encoding !== "windows-1251",
    remaining: effectiveLimit,
    signal,
    getFile,
  });
  matches.push(...utfPass.matches);
  matchLimitReached ||= utfPass.matchLimitReached;

  if (matches.length < effectiveLimit) {
    const cp1251Pass = await runPass({
      rgPath,
      args,
      encoding: "windows-1251",
      acceptsEncoding: (encoding) => encoding === "windows-1251",
      remaining: effectiveLimit - matches.length,
      signal,
      getFile,
    });
    matches.push(...cp1251Pass.matches);
    matchLimitReached ||= cp1251Pass.matchLimitReached;
  }

  if (matches.length === 0) {
    return {
      content: [{ type: "text", text: "No matches found" }],
      details: undefined,
    };
  }

  const truncateLine = native.truncateLine ?? fallbackTruncateLine;
  const truncateHead = native.truncateHead ?? fallbackTruncateHead;
  const formatSize = native.formatSize ?? fallbackFormatSize;
  const maxBytes = native.DEFAULT_MAX_BYTES ?? DEFAULT_MAX_BYTES;
  let linesTruncated = false;
  const outputLines = [];

  const formatBlock = async (filePath, lineNumber) => {
    const relativePath = formatPath(filePath);
    const lines = await getFileLines(filePath);
    if (!lines.length) return [`${relativePath}:${lineNumber}: (unable to read file)`];
    const block = [];
    const start = contextValue > 0 ? Math.max(1, lineNumber - contextValue) : lineNumber;
    const end = contextValue > 0 ? Math.min(lines.length, lineNumber + contextValue) : lineNumber;
    for (let current = start; current <= end; current += 1) {
      const lineText = lines[current - 1] ?? "";
      const sanitized = lineText.replace(/\r/g, "");
      const isMatchLine = current === lineNumber;
      const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) linesTruncated = true;
      if (isMatchLine) block.push(`${relativePath}:${current}: ${truncatedText}`);
      else block.push(`${relativePath}-${current}- ${truncatedText}`);
    }
    return block;
  };

  for (const match of matches) {
    if (contextValue === 0 && match.lineText !== undefined) {
      const relativePath = formatPath(match.filePath);
      const sanitized = match.lineText
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "")
        .replace(/\n$/, "");
      const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) linesTruncated = true;
      outputLines.push(`${relativePath}:${match.lineNumber}: ${truncatedText}`);
    } else {
      outputLines.push(...await formatBlock(match.filePath, match.lineNumber));
    }
  }

  const rawOutput = outputLines.join("\n");
  const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
  let output = truncation.content;
  const details = {};
  const notices = [];

  if (matchLimitReached) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(maxBytes)} limit reached`);
    details.truncation = truncation;
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

  return {
    content: [{ type: "text", text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}
