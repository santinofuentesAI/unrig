/**
 * Incremental byte-offset reader and per-session state cache under `.unrig/state/`.
 * Reads only newly appended bytes when re-auditing large JSONL transcripts.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function hashSessionKey(sessionFilePath) {
  return crypto.createHash("sha256").update(path.resolve(sessionFilePath)).digest("hex").slice(0, 16);
}

export function getStateDir(cwd) {
  return path.join(cwd, ".unrig", "state");
}

export function getStatePath(cwd, sessionFilePath) {
  return path.join(getStateDir(cwd), `${hashSessionKey(sessionFilePath)}.json`);
}

export function loadSessionState(cwd, sessionFilePath) {
  const statePath = getStatePath(cwd, sessionFilePath);
  if (!fs.existsSync(statePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

export function saveSessionState(cwd, sessionFilePath, state) {
  const stateDir = getStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  const statePath = getStatePath(cwd, sessionFilePath);
  fs.writeFileSync(statePath, JSON.stringify(state), "utf8");
  return statePath;
}

export function hashFileHead(filePath, length = 256) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const n = fs.readSync(fd, buf, 0, length, 0);
    return {
      headBytes: n,
      headHash: crypto.createHash("sha256").update(buf.subarray(0, n)).digest("hex").slice(0, 16),
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read only complete UTF-8 lines starting from `byteOffset`.
 * Returns `{ lines, nextOffset, reset, headBytes, headHash }` where `reset` is true if file shrank or head changed.
 */
export function readIncrementalLines(filePath, byteOffset = 0, expectedHeadHash = "", expectedHeadBytes = 0) {
  const stat = fs.statSync(filePath);
  const probeLen = expectedHeadBytes > 0 ? expectedHeadBytes : 256;
  const head = stat.size > 0 ? hashFileHead(filePath, probeLen) : { headBytes: 0, headHash: "" };
  let startOffset = byteOffset;
  let reset = false;

  if (stat.size < startOffset || (expectedHeadHash && head.headHash && expectedHeadHash !== head.headHash)) {
    startOffset = 0;
    reset = true;
  }

  const finalHead = reset && stat.size > 0 ? hashFileHead(filePath, 256) : head;
  const remaining = stat.size - startOffset;
  if (remaining <= 0) {
    return { lines: [], nextOffset: startOffset, reset, headBytes: finalHead.headBytes, headHash: finalHead.headHash };
  }

  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(remaining);
    let bytesReadTotal = 0;
    while (bytesReadTotal < remaining) {
      const n = fs.readSync(fd, buffer, bytesReadTotal, remaining - bytesReadTotal, startOffset + bytesReadTotal);
      if (n <= 0) break;
      bytesReadTotal += n;
    }

    const slice = buffer.subarray(0, bytesReadTotal);
    const lastNewline = slice.lastIndexOf(0x0a);
    let completeBuf;
    let nextOffset;

    if (lastNewline === -1) {
      const candidate = slice.toString("utf8").trim();
      if (!candidate) {
        return { lines: [], nextOffset: startOffset, reset };
      }
      try {
        JSON.parse(candidate);
        return { lines: [candidate], nextOffset: startOffset + bytesReadTotal, reset, headBytes: finalHead.headBytes, headHash: finalHead.headHash };
      } catch {
        // Incomplete JSON line without trailing newline; wait for next append.
        return { lines: [], nextOffset: startOffset, reset, headBytes: finalHead.headBytes, headHash: finalHead.headHash };
      }
    } else {
      completeBuf = slice.subarray(0, lastNewline + 1);
      nextOffset = startOffset + lastNewline + 1;
    }

    const text = completeBuf.toString("utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return { lines, nextOffset, reset, headBytes: finalHead.headBytes, headHash: finalHead.headHash };
  } finally {
    fs.closeSync(fd);
  }
}
