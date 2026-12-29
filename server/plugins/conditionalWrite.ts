// gui-chat-protocol FileOps.writeIf (2.4): write only if the stored file is
// still the one the caller decided on. Called with the write lock held (see
// fileLock.ts) on the rooted FileOps's lexical path, which it resolves with
// the OS's realpath only: a guessed resolution could name another file.
//
// A create is exclusive on disk: the bytes go to a temporary file that is then
// hard-linked into place, and link() refuses a name that exists, including one
// differing only in case on a case-insensitive disk. A replace renames a
// temporary file over the target, so a reader never sees half-written bytes.
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { WriteConflictError, type WriteExpectation } from "gui-chat-protocol";

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string"
    ? new TextEncoder().encode(content)
    : new Uint8Array(content);
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function hasCode(error: unknown, code: string): boolean {
  return errorCode(error) === code;
}

const MISSING_FILE_CODES = new Set<unknown>(["ENOENT", "ENOTDIR", "EISDIR"]);

/** A hidden sibling of `target` that no other writer chooses. Fixed length,
 *  so a name near the file system's limit still has a temporary beside it. */
function temporaryBeside(target: string): string {
  return path.join(path.dirname(target), `.${randomUUID()}.tmp`);
}

async function readOrNull(target: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await fs.readFile(target));
  } catch (error) {
    // Nothing stored is a file there: missing, under a file, or a folder.
    if (MISSING_FILE_CODES.has(errorCode(error))) return null;
    throw error;
  }
}

/** Writes `bytes` to a temporary sibling, hands it to `place`, and always
 *  removes the temporary, also when writing it failed part way. */
async function viaTemporary(
  target: string,
  bytes: Uint8Array,
  place: (temporary: string) => Promise<void>,
): Promise<void> {
  const temporary = temporaryBeside(target);
  try {
    await fs.writeFile(temporary, bytes, { flag: "wx" });
    await place(temporary);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** `bytes` as text, or throws when that text would name other bytes: a name
 *  that is not UTF-8 decodes with U+FFFD, which can be another file's name. */
export function exactPathText(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new Error(`path is not valid UTF-8: ${text}`);
  }
  return text;
}

async function realpathText(target: string): Promise<string> {
  return exactPathText(await fs.realpath(target, { encoding: "buffer" }));
}

/** Throws unless a path the OS resolved lies inside the plugin's root. */
export type RequireInside = (realPath: string) => Promise<void>;

async function existsAsEntry(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (MISSING_FILE_CODES.has(errorCode(error))) return false;
    throw error;
  }
}

/** The OS's own resolution of `abs`'s folder, joined with its name: a name
 *  that exists in any form, a dangling symlink included, is left in place. */
async function createTarget(
  abs: string,
  inside: RequireInside,
): Promise<string> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const folder = await realpathText(path.dirname(abs));
  await inside(folder);
  return path.join(folder, path.basename(abs));
}

async function createExclusive(
  abs: string,
  rel: string,
  bytes: Uint8Array,
  inside: RequireInside,
): Promise<void> {
  const target = await createTarget(abs, inside);
  if (await existsAsEntry(target)) throw new WriteConflictError(rel);
  await viaTemporary(target, bytes, async (temporary) => {
    try {
      await fs.link(temporary, target);
    } catch (error) {
      if (hasCode(error, "EEXIST")) {
        throw new WriteConflictError(rel, { cause: error });
      }
      throw error;
    }
  });
}

/** Throws unless `abs` is missing or a regular file. A pipe or device could
 *  block a read or write forever, and every plugin write waits behind it. */
export async function refuseSpecialFile(
  abs: string,
  rel: string,
): Promise<void> {
  const found = await statOrNull(abs);
  if (found && !found.isFile() && !found.isDirectory()) {
    throw new Error(`${rel} is not a regular file; refusing to write it`);
  }
}

async function statOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.stat(target);
  } catch (error) {
    if (MISSING_FILE_CODES.has(errorCode(error))) return null;
    throw error;
  }
}

/** Renaming over one of several hard links splits it from the others, which
 *  keep the old bytes under the old token; the protocol lets a host refuse. */
function refuseHardLinked(found: Stats, rel: string): void {
  if (found.nlink > 1) {
    throw new Error(
      `${rel} has other hard links; refusing a conditional write`,
    );
  }
}

/** The OS's own resolution of `abs`, or null when it names no file. */
async function realFileOrNull(abs: string): Promise<string | null> {
  try {
    return await realpathText(abs);
  } catch (error) {
    if (MISSING_FILE_CODES.has(errorCode(error))) return null;
    throw error;
  }
}

async function replaceIfSame(
  abs: string,
  rel: string,
  bytes: Uint8Array,
  sha256: string,
  inside: RequireInside,
): Promise<void> {
  const target = await realFileOrNull(abs);
  if (target !== null) await inside(target);
  // Only a regular file is read: a pipe or device could block the queue.
  const found = target === null ? null : await statOrNull(target);
  if (target === null || !found?.isFile()) throw new WriteConflictError(rel);
  refuseHardLinked(found, rel);
  const stored = await readOrNull(target);
  if (stored === null || sha256Hex(stored) !== sha256) {
    throw new WriteConflictError(rel);
  }
  await viaTemporary(target, bytes, (temporary) =>
    fs.rename(temporary, target),
  );
}

/** Writes `content` at `abs` if it matches `expect`; `rel` names it in a
 *  conflict. Only paths the OS itself resolves are written, never a guess. */
export async function writeIfAt(
  abs: string,
  rel: string,
  content: string | Uint8Array,
  expect: WriteExpectation,
  inside: RequireInside,
): Promise<{ sha256: string }> {
  const bytes = toBytes(content);
  if (expect === "absent") await createExclusive(abs, rel, bytes, inside);
  else await replaceIfSame(abs, rel, bytes, expect.sha256, inside);
  return { sha256: sha256Hex(bytes) };
}
