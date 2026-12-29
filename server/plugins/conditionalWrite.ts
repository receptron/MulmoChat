// gui-chat-protocol FileOps.writeIf (2.4): write only if the stored file is
// still the one the caller decided on. Called with the file lock held (see
// fileLock.ts), on the real path the rooted FileOps resolved.
//
// A create is exclusive on disk: the bytes go to a temporary file that is then
// hard-linked into place, and link() refuses a name that exists, including one
// differing only in case on a case-insensitive disk. A replace renames a
// temporary file over the target, so a reader never sees half-written bytes.
import { createHash, randomUUID } from "node:crypto";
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

async function createExclusive(
  target: string,
  rel: string,
  bytes: Uint8Array,
): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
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

/** A file with other hard links is another key for the same bytes, which no
 *  lock here can see; the protocol lets a host refuse such an alias. */
async function refuseHardLinked(target: string, rel: string): Promise<void> {
  const { nlink } = await fs.stat(target);
  if (nlink > 1) {
    throw new Error(
      `${rel} has other hard links; refusing a conditional write`,
    );
  }
}

async function replaceIfSame(
  target: string,
  rel: string,
  bytes: Uint8Array,
  sha256: string,
): Promise<void> {
  const stored = await readOrNull(target);
  if (stored === null || sha256Hex(stored) !== sha256) {
    throw new WriteConflictError(rel);
  }
  await refuseHardLinked(target, rel);
  await viaTemporary(target, bytes, (temporary) =>
    fs.rename(temporary, target),
  );
}

/** Writes `content` to `target` if it matches `expect`; `rel` names it in a conflict. */
export async function writeIfAt(
  target: string,
  rel: string,
  content: string | Uint8Array,
  expect: WriteExpectation,
): Promise<{ sha256: string }> {
  const bytes = toBytes(content);
  if (expect === "absent") await createExclusive(target, rel, bytes);
  else await replaceIfSame(target, rel, bytes, expect.sha256);
  return { sha256: sha256Hex(bytes) };
}
