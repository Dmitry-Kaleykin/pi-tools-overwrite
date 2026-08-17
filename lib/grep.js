import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { detectAndDecode } from "./encoding.js";

const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_BYTES = 50 * 1024;
const GREP_MAX_LINE_LENGTH = 500;

function resolveInputPath(input, cwd) {
  let value = input || ".";
  if (value === "~") value = homedir();
  else if (value.startsWith("~/")) value = path.join(homedir(), value.slice(2));
  return path.resolve(cwd, value);
}

function truncateLine(line) {
  if (line.length <= GREP_MAX_LINE_LENGTH) {
    return { text: line, wasTruncated: false };
  }
  return {
    text: `${line.slice(0, GREP_MAX_LINE_LENGTH)}... [truncated]`,
    wasTruncated: true,
  };
}

function truncateOutput(content) {
  const bytes = Buffer.byteLength(content, "utf8");
  const lines = content === "" ? [] : content.split("\n");
  if (bytes <= DEFAULT_MAX_BYTES) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines: lines.length,
      totalBytes: bytes,
      outputLines: lines.length,
      outputBytes: bytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines: Number.MAX_SAFE_INTEGER,
      maxBytes: DEFAULT_MAX_BYTES,
    };
  }

  const output = [];
  let outputBytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8") + (output.length > 0 ? 1 : 0);
    if (outputBytes + lineBytes > DEFAULT_MAX_BYTES) break;
    output.push(line);
    outputBytes += lineBytes;
  }

  const result = output.join("\n");
  return {
    content: result,
    truncated: true,
    truncatedBy: "bytes",
    totalLines: lines.length,
    totalBytes: bytes,
    outputLines: output.length,
    outputBytes: Buffer.byteLength(result, "utf8"),
    lastLinePartial: false,
    firstLineExceedsLimit: output.length === 0 && lines.length > 0,
    maxLines: Number.MAX_SAFE_INTEGER,
    maxBytes: DEFAULT_MAX_BYTES,
  };
}

function normalizeLines(text) {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function formatSize(bytes) {
  return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`;
}

async function runRipgrepPass({
  args,
  encoding,
  acceptEncoding,
  remaining,
  signal,
  rgCommand,
  getFile,
}) {
  const passArgs = [...args];
  if (encoding) passArgs.splice(4, 0, "--encoding", encoding);

  const child = spawn(rgCommand, passArgs, { stdio: ["ignore", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  let killedForLimit = false;
  let aborted = false;

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const completion = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  const onAbort = () => {
    aborted = true;
    child.kill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const matches = [];
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;

      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }

      if (event.type !== "match") continue;
      const rawPath = event.data?.path?.text;
      const lineNumber = event.data?.line_number;
      if (!rawPath || typeof lineNumber !== "number") continue;

      const filePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(rawPath);
      const file = await getFile(filePath);
      if (!file || !acceptEncoding(file.encoding)) continue;

      matches.push({ filePath, lineNumber, file });
      if (matches.length >= remaining) {
        killedForLimit = true;
        child.kill();
        break;
      }
    }

    const code = await completion;
    if (aborted || signal?.aborted) throw new Error("Operation aborted");
    if (!killedForLimit && code !== 0 && code !== 1) {
      throw new Error(stderr.trim() || `ripgrep exited with code ${code}`);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    lines.close();
  }

  return { matches, limitReached: killedForLimit };
}

/**
 * Run two native ripgrep passes and keep only files whose detected encoding
 * matches the pass. This preserves ripgrep's regex and gitignore behavior while
 * allowing a UTF-8 pattern to match both UTF-8 and Windows-1251 files.
 */
export async function executeEncodingAwareGrep(
  { pattern, path: searchDir, glob, ignoreCase, literal, context, limit },
  { cwd, forcedEncoding = "auto", signal, rgCommand = "rg" },
) {
  if (signal?.aborted) throw new Error("Operation aborted");

  const searchPath = resolveInputPath(searchDir, cwd);
  let isDirectory;
  try {
    isDirectory = (await stat(searchPath)).isDirectory();
  } catch {
    throw new Error(`Path not found: ${searchPath}`);
  }

  const effectiveLimit = Math.max(1, limit ?? DEFAULT_LIMIT);
  const contextValue = context && context > 0 ? context : 0;
  const fileCache = new Map();

  const getFile = async (filePath) => {
    if (!fileCache.has(filePath)) {
      const pending = readFile(filePath)
        .then((buffer) => {
          const decoded = detectAndDecode(buffer, forcedEncoding);
          return { encoding: decoded.encoding, lines: normalizeLines(decoded.text) };
        })
        .catch(() => null);
      fileCache.set(filePath, pending);
    }
    return fileCache.get(filePath);
  };

  const args = ["--json", "--line-number", "--color=never", "--hidden"];
  if (ignoreCase) args.push("--ignore-case");
  if (literal) args.push("--fixed-strings");
  if (glob) args.push("--glob", glob);
  args.push("--", pattern, searchPath);

  const matches = [];
  let matchLimitReached = false;

  const utfPass = await runRipgrepPass({
    args,
    acceptEncoding: (encoding) => encoding !== "windows-1251",
    remaining: effectiveLimit,
    signal,
    rgCommand,
    getFile,
  });
  matches.push(...utfPass.matches);
  matchLimitReached ||= utfPass.limitReached;

  if (matches.length < effectiveLimit) {
    const cp1251Pass = await runRipgrepPass({
      args,
      encoding: "windows-1251",
      acceptEncoding: (encoding) => encoding === "windows-1251",
      remaining: effectiveLimit - matches.length,
      signal,
      rgCommand,
      getFile,
    });
    matches.push(...cp1251Pass.matches);
    matchLimitReached ||= cp1251Pass.limitReached;
  }

  if (matches.length === 0) {
    return {
      content: [{ type: "text", text: "No matches found" }],
      details: undefined,
    };
  }

  let linesTruncated = false;
  const outputLines = [];
  const formatPath = (filePath) => {
    if (isDirectory) {
      const relative = path.relative(searchPath, filePath);
      if (relative && !relative.startsWith("..")) return relative.replaceAll("\\", "/");
    }
    return path.basename(filePath);
  };

  for (const match of matches) {
    const relativePath = formatPath(match.filePath);
    const start = contextValue > 0 ? Math.max(1, match.lineNumber - contextValue) : match.lineNumber;
    const end = contextValue > 0
      ? Math.min(match.file.lines.length, match.lineNumber + contextValue)
      : match.lineNumber;

    for (let current = start; current <= end; current += 1) {
      const { text, wasTruncated } = truncateLine(match.file.lines[current - 1] ?? "");
      linesTruncated ||= wasTruncated;
      const separator = current === match.lineNumber ? ":" : "-";
      outputLines.push(`${relativePath}${separator}${current}${separator} ${text}`);
    }
  }

  const truncation = truncateOutput(outputLines.join("\n"));
  let output = truncation.content;
  const details = {};
  const notices = [];

  if (matchLimitReached) {
    details.matchLimitReached = effectiveLimit;
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
  }
  if (truncation.truncated) {
    details.truncation = truncation;
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (linesTruncated) {
    details.linesTruncated = true;
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

  return {
    content: [{ type: "text", text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}
