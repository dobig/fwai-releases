import { Directory, File, Paths } from "expo-file-system";

import { fileName } from "./chatFileNames";

// fwai: named copies of chat attachments for showing and opening (the store keeps files by id,
// and bytes it did not keep have no file yet). Each store handle owns one directory under
// cache/fwai-chat-open; closing the handle deletes it, a recall or clear deletes a file's entry,
// and deleting the account's history deletes them all. Files are written natively.

let handles = 0;
/** Set once this process swept what earlier processes left (killed before closing). */
let swept = false;

export interface ChatTempScope {
  closed: boolean;
  readonly directory: Directory;
}

const root = () => new Directory(Paths.cache, "fwai-chat-open");

export function makeTempScope(): ChatTempScope {
  // No scope of this process exists yet: everything there is an earlier process's.
  if (!swept) {
    swept = true;
    remove(root());
  }
  handles += 1;
  return { closed: false, directory: new Directory(root(), `h${handles}-${Date.now()}`) };
}

const isScope = (scope: unknown): scope is ChatTempScope =>
  typeof scope === "object" &&
  scope !== null &&
  (scope as ChatTempScope).directory instanceof Directory;

const remove = (target: Directory) => {
  try {
    if (target.exists) target.delete();
  } catch {
    // Gone already.
  }
};

export function closeTempScope(scope: ChatTempScope) {
  scope.closed = true;
  remove(scope.directory);
}

/** A recall or clear: the file's copies go now, not with the handle. */
export function forgetTempFile(scope: unknown, fileId: string) {
  if (isScope(scope)) remove(new Directory(scope.directory, fileId));
}

/** Every handle's copies, for deleting this device's history. */
export function removeAllTempFiles() {
  remove(root());
}

/**
 * The attachment under its own name in the handle's directory, written from bytes or copied from
 * the stored file once. Null once the handle closed: nothing is made that would outlive it.
 */
export function tempFile(
  scope: unknown,
  attachment: { readonly id: string; readonly name: string },
  source: Uint8Array | string,
): File | null {
  if (!isScope(scope) || scope.closed) return null;
  let named: File | undefined;
  try {
    const directory = new Directory(scope.directory, attachment.id);
    if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
    named = new File(directory, fileName(attachment.name));
    if (!named.exists) {
      // Sync variants: the file is complete before anyone shows or shares it, and a failure
      // lands here (`write`/`copy` return promises in expo-file-system 58).
      if (typeof source === "string") new File(source).copySync(named);
      else named.writeSync(source);
    }
    return named;
  } catch {
    // A full disk or a name the file system refuses: shown as unavailable, never stuck, and no
    // partial file left to be taken for a whole one next time.
    try {
      if (named?.exists) named.delete();
    } catch {
      // Gone already.
    }
    return null;
  }
}
