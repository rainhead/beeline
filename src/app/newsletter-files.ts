import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The image files of newsletter issues (beeline-2zej.7): one flat folder
 * (config.newsletterFilesDir, BEELINE_NEWSLETTER_FILES), each file named by
 * the SHA-256 of its bytes, so two issues sending one picture keep one file and
 * a name can never be taken for a path. The folder is outside the store and
 * outside the nightly backup, which carries single named files only
 * (src/store-backup.ts): restoring means posting the issues again, and a repeat
 * of a known message writes any file that is missing.
 */

/** The types an issue's image may have. Never SVG, which can carry script. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** The type of an image from its first bytes, or null where they are none of the allowed ones. What a sender says the type is counts for nothing. */
export function sniffImageType(bytes: Uint8Array): ImageType | null {
  const at = (offset: number, text: string) => text.split("").every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (at(0, "GIF87a") || at(0, "GIF89a"))) return "image/gif";
  if (bytes.length >= 12 && at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  return null;
}

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const NAME = /^[0-9a-f]{64}$/;

/** The path of the file for a hash; refuses anything that is not 64 hex digits, so a name never leaves the folder. */
export function imagePath(dir: string, sha256: string): string {
  if (!NAME.test(sha256)) throw new Error("an image file is named by a SHA-256 in lower-case hex");
  return join(dir, sha256);
}

/** Write the file for these bytes unless it is already there. Written to a name of its own and moved into place, so a reader never sees half a file. True where it wrote. */
export async function writeImageIfMissing(dir: string, bytes: Uint8Array): Promise<boolean> {
  const path = imagePath(dir, sha256Hex(bytes));
  try {
    await stat(path);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await mkdir(dir, { recursive: true });
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes);
    await rename(partial, path);
  } catch (err) {
    // Do not leave the half-written name behind, and report the failure that mattered, not one from the clean-up.
    await rm(partial, { force: true }).catch(() => undefined);
    throw err;
  }
  return true;
}

/** The bytes of the file for a hash, or null where it is not there. */
export async function readImage(dir: string, sha256: string): Promise<Buffer | null> {
  try {
    return await readFile(imagePath(dir, sha256));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Whether the file for a hash is on disk. */
export async function imageFileExists(dir: string, sha256: string): Promise<boolean> {
  try {
    await stat(imagePath(dir, sha256));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
