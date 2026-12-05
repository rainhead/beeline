import { randomBytes } from "node:crypto";
import { type FileHandle, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Where the program that reads the newsletter mailbox
 * (src/newsletter-reader.ts) and the command that signs it in
 * (src/newsletter-sign-in.ts) keep what they need, in a folder of their own,
 * `~/.config/beeline-gmail/`:
 *
 * - `settings.env`: `NAME=value` lines that are not secret, written by hand.
 * - `api-key`: the OAuth client's secret, alone in the file, put there by the
 *   owner with `put-secret` (see docs/runbooks/newsletter-reader.md).
 * - `token`: the refresh token, alone in the file, written only by the sign-in
 *   command.
 *
 * A secret is never one line among settings, and nothing a person types into a
 * file is a secret. Each path has an environment variable that overrides it, for
 * tests. Nothing here returns a value into a message: an error says which
 * file or setting is wrong and never what it holds.
 */

export const CREDENTIALS_DIR = join(homedir(), ".config", "beeline-gmail");

export type Paths = { settings: string; clientSecret: string; token: string };

/** The three files, each from its environment variable or the default place. */
export function credentialPaths(env: NodeJS.ProcessEnv): Paths {
  const pick = (name: string, file: string) => env[name]?.trim() || join(CREDENTIALS_DIR, file);
  return {
    settings: pick("BEELINE_GMAIL_SETTINGS", "settings.env"),
    clientSecret: pick("BEELINE_GMAIL_API_KEY_FILE", "api-key"),
    token: pick("BEELINE_GMAIL_TOKEN_FILE", "token"),
  };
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

/** The names that used to be settings and are secrets, with the file each one now lives in. */
const MOVED: Record<string, keyof Paths> = { GMAIL_CLIENT_SECRET: "clientSecret", GMAIL_REFRESH_TOKEN: "token" };

/** The names that may be given in the environment as well as in the settings file. */
const SETTING_NAMES = ["GMAIL_CLIENT_ID", "NEWSLETTER_LIST_ID", "BEELINE_ORIGIN", "NEWSLETTER_SLUG", "GMAIL_USER", "BEELINE_CURLRC"];

/**
 * The settings: the file's lines overlaid by the environment, with the
 * environment winning. A secret named as a setting, in the file or in the
 * environment, is refused with a line that says where it goes now.
 */
export async function readSettings(env: NodeJS.ProcessEnv, paths: Paths): Promise<Map<string, string>> {
  let text: string;
  try {
    text = await readFile(paths.settings, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new CredentialsError(`the settings file ${paths.settings} does not exist (see docs/runbooks/newsletter-reader.md)`);
    throw new CredentialsError(`the settings file ${paths.settings} cannot be read`);
  }
  const file = parseEnvFile(text);
  for (const [name, where] of Object.entries(MOVED)) {
    const inFile = file.has(name);
    if (inFile || (env[name] ?? "") !== "") {
      throw new CredentialsError(`${name} is no longer a setting (found in ${inFile ? paths.settings : "the environment"}): a secret goes alone in its own file, ${paths[where]}, and the value is not echoed here; remove it from the settings`);
    }
  }
  const out = new Map(file);
  for (const name of SETTING_NAMES) {
    const v = env[name]?.trim();
    if (v) out.set(name, v);
  }
  return out;
}

/**
 * A secret kept alone in a file: refused if anyone but its owner can read the
 * file (checked on the handle the text is read from), and the text is trimmed
 * and, unless `oneLine` is false, must be one line. A missing file is an error
 * that says so.
 */
export async function readSecretFile(path: string, what: string, opts: { oneLine?: boolean } = {}): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new CredentialsError(`the file for the ${what}, ${path}, does not exist (see docs/runbooks/newsletter-reader.md)`);
    throw new CredentialsError(`the file for the ${what}, ${path}, cannot be opened`);
  }
  try {
    if (((await handle.stat()).mode & 0o077) !== 0) throw new CredentialsError(`the file for the ${what}, ${path}, can be read by others; run chmod 600 on it`);
    const secret = (await handle.readFile("utf8")).trim();
    if (secret === "" || (opts.oneLine !== false && /[\r\n]/.test(secret))) throw new CredentialsError(`the file for the ${what}, ${path}, must hold the ${what} alone on one line`);
    return secret;
  } finally {
    await handle.close();
  }
}

/**
 * Writes a secret alone to its file, for the sign-in command: to a sibling file
 * made exclusively with mode 600, renamed into place once the write has
 * succeeded and removed if anything fails. The folder is made with mode 700 if
 * it is not there.
 */
export async function writeSecretFile(path: string, secret: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const scratch = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(scratch, `${secret}\n`, { mode: 0o600, flag: "wx" });
    await rename(scratch, path);
  } catch (e) {
    await rm(scratch, { force: true });
    throw e;
  }
}

/**
 * The OAuth client's id and secret, from the `api-key` file. A file whose
 * trimmed text starts with `{` is Google's client JSON, and the id and secret
 * come from its `installed` or `web` object; `GMAIL_CLIENT_ID` in the settings
 * is then not needed, and if it is there and differs from the file's, that is
 * an error. Any other file is the bare secret on one line, and the id must be in
 * the settings. A message names a missing field and never quotes the file.
 */
export async function readClient(path: string, settingsClientId: string | undefined): Promise<{ clientId: string; clientSecret: string }> {
  const text = await readSecretFile(path, "OAuth client", { oneLine: false });
  if (!text.startsWith("{")) {
    if (/[\r\n]/.test(text)) throw new CredentialsError(`the file for the OAuth client, ${path}, is neither Google's client JSON nor the client secret alone on one line`);
    if (!settingsClientId) throw new CredentialsError(`GMAIL_CLIENT_ID is needed in the settings when ${path} holds the bare client secret`);
    return { clientId: settingsClientId, clientSecret: text };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CredentialsError(`the file for the OAuth client, ${path}, starts like JSON but is not valid JSON`);
  }
  const top = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const inner = top.installed ?? top.web;
  if (typeof inner !== "object" || inner === null) throw new CredentialsError(`the OAuth client JSON in ${path} has no "installed" or "web" object`);
  const fields = inner as Record<string, unknown>;
  // each field is trimmed before it is checked, and the trimmed values are the ones compared and returned
  const got: Record<string, string> = {};
  for (const name of ["client_id", "client_secret"]) {
    const v = typeof fields[name] === "string" ? (fields[name] as string).trim() : "";
    if (v === "") throw new CredentialsError(`the OAuth client JSON in ${path} has no ${name}`);
    got[name] = v;
  }
  const clientId = got.client_id!;
  if (settingsClientId && settingsClientId !== clientId) throw new CredentialsError(`GMAIL_CLIENT_ID in the settings differs from the client_id in ${path}; remove it from the settings or fix the file`);
  return { clientId, clientSecret: got.client_secret! };
}
