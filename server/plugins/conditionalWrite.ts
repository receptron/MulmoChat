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

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** A sibling of `target`, hidden, that no other writer chooses. */
function temporaryBeside(target: string): string {
  const name = `.${path.basename(target)}.${randomUUID()}.tmp`;
  return path.join(path.dirname(target), name);
}

async function readOrNull(target: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await fs.readFile(target));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

async function createExclusive(
  target: string,
  rel: string,
  bytes: Uint8Array,
): Promise<void> {
  const temporary = temporaryBeside(target);
  await fs.writeFile(temporary, bytes, { flag: "wx" });
  try {
    await fs.link(temporary, target);
  } catch (error) {
    if (hasCode(error, "EEXIST"))
      throw new WriteConflictError(rel, { cause: error });
    throw error;
  } finally {
    await fs.rm(temporary, { force: true });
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
  const temporary = temporaryBeside(target);
  await fs.writeFile(temporary, bytes, { flag: "wx" });
  try {
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/** Writes `content` to `target` if it matches `expect`; `rel` names it in a conflict. */
export async function writeIfAt(
  target: string,
  rel: string,
  content: string | Uint8Array,
  expect: WriteExpectation,
): Promise<{ sha256: string }> {
  const bytes = toBytes(content);
  await fs.mkdir(path.dirname(target), { recursive: true });
  if (expect === "absent") await createExclusive(target, rel, bytes);
  else await replaceIfSame(target, rel, bytes, expect.sha256);
  return { sha256: sha256Hex(bytes) };
}
