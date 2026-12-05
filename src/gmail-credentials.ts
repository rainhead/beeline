import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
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

/** Reads the credentials file, refusing one that anyone but its owner can read. A missing file is an error. */
export async function readCredentialsFile(path: string): Promise<Map<string, string>> {
  let mode: number;
  try {
    mode = (await stat(path)).mode;
  } catch {
    throw new CredentialsError(`the credentials file ${path} does not exist (see docs/runbooks/newsletter-reader.md)`);
  }
  if ((mode & 0o077) !== 0) throw new CredentialsError(`the credentials file ${path} can be read by others; run chmod 600 on it`);
  return parseEnvFile(await readFile(path, "utf8"));
}

/**
 * Puts `NAME=value` into the file, replacing a line for NAME that is there and
 * keeping every other line as it is. It writes a file of its own beside the
 * original and renames it into place, with mode 600 from the start.
 */
export async function setCredential(path: string, name: string, value: string): Promise<void> {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch {
    // a new file
  }
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const own = new RegExp(`^\\s*(export\\s+)?${name}\\s*=`);
  const at = lines.findIndex((l) => own.test(l));
  const line = `${name}=${value}`;
  if (at >= 0) lines[at] = line;
  else lines.push(line);
  const scratch = `${path}.${process.pid}.tmp`;
  await writeFile(scratch, `${lines.join("\n")}\n`, { mode: 0o600 });
  await chmod(scratch, 0o600);
  await rename(scratch, path);
}
