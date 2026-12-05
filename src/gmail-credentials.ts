import { randomBytes } from "node:crypto";
import { type FileHandle, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The file that holds the Gmail credentials of the program that reads the
 * newsletter mailbox (src/newsletter-reader.ts) and of the command that signs
 * it in (src/newsletter-sign-in.ts): `NAME=value` lines in one file, mode 600,
 * at `~/.config/beeline/gmail-reader.env` unless `BEELINE_GMAIL_ENV` names
 * another. Nothing here ever returns a value into a message: an error says
 * which setting is wrong and never what it holds.
 */

export const DEFAULT_CREDENTIALS_PATH = join(homedir(), ".config", "beeline", "gmail-reader.env");

/** Where the credentials file is: `BEELINE_GMAIL_ENV`, or the default. */
export function credentialsPath(env: NodeJS.ProcessEnv): string {
  const named = env.BEELINE_GMAIL_ENV?.trim();
  return named ? named : DEFAULT_CREDENTIALS_PATH;
}

/** The `NAME=value` lines of an env file. Blank lines and `#` comments are skipped; one pair of quotes around a value is removed. */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const name = line.slice(0, at).trim().replace(/^export\s+/, "");
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1);
    out.set(name, value);
  }
  return out;
}

/** Thrown for a file or setting that is wrong; the message never holds a value. */
export class CredentialsError extends Error {}

/** Reads the credentials file, refusing one that anyone but its owner can read. A missing file is an error. The permissions are checked on the handle the text is read from. */
export async function readCredentialsFile(path: string): Promise<Map<string, string>> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new CredentialsError(`the credentials file ${path} does not exist (see docs/runbooks/newsletter-reader.md)`);
    throw new CredentialsError(`the credentials file ${path} cannot be opened`);
  }
  try {
    if (((await handle.stat()).mode & 0o077) !== 0) throw new CredentialsError(`the credentials file ${path} can be read by others; run chmod 600 on it`);
    return parseEnvFile(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

/**
 * Puts `NAME=value` into the file. The first line for NAME is replaced and any
 * later line for it removed (the reader takes the last, so a duplicate left
 * behind would win); every other line stays. Only a missing file is treated as
 * a new one: any other failure to read it stops the save with the file as it
 * was. The new text goes to a sibling file made exclusively with mode 600 and
 * is renamed into place after the write succeeded; the sibling is removed if
 * anything fails.
 */
export async function setCredential(path: string, name: string, value: string): Promise<void> {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new CredentialsError(`the credentials file ${path} cannot be read, so it was left alone`);
  }
  const own = new RegExp(`^\\s*(export\\s+)?${name}\\s*=`);
  const lines: string[] = [];
  let placed = false;
  for (const l of text === "" ? [] : text.replace(/\n$/, "").split("\n")) {
    if (!own.test(l)) lines.push(l);
    else if (!placed) {
      lines.push(`${name}=${value}`);
      placed = true;
    }
  }
  if (!placed) lines.push(`${name}=${value}`);
  const scratch = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(scratch, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
    await rename(scratch, path);
  } catch (e) {
    await rm(scratch, { force: true });
    throw e;
  }
}
