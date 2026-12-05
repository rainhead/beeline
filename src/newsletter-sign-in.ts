import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { CredentialsError, credentialPaths, readClient, readSettings, writeSecretFile } from "./gmail-credentials.js";

/**
 * `pnpm newsletters:sign-in`: the owner of the mailbox runs this once, himself,
 * in a terminal. It follows Google's loopback flow for installed apps
 * (https://developers.google.com/identity/protocols/oauth2/native-app): it
 * prints the address to open, listens on 127.0.0.1 for Google's redirect,
 * exchanges the code (with PKCE) and writes the refresh token alone into its
 * own file (`token`, see src/gmail-credentials.ts). It prints the consent address, which
 * holds the client id and is not secret, and never the secret, the code or the
 * token.
 */

export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

type Io = {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** Milliseconds to wait for the redirect before giving up. */
  timeoutMs?: number;
  /** Milliseconds allowed for the token exchange, answer included (60 seconds). */
  exchangeTimeoutMs?: number;
};

const base64url = (b: Buffer) => b.toString("base64url");

export async function signIn(argv: readonly string[], io: Io): Promise<number> {
  if (argv.length > 0) {
    io.err("usage: pnpm newsletters:sign-in\n");
    return 2;
  }
  const paths = credentialPaths(io.env);
  let clientId: string;
  let clientSecret: string;
  try {
    const client = await readClient(paths.clientSecret, (await readSettings(io.env, paths)).get("GMAIL_CLIENT_ID")?.trim());
    ({ clientId, clientSecret } = client);
  } catch (e) {
    if (!(e instanceof CredentialsError)) throw e;
    io.err(`${e.message}\n`);
    return 2;
  }
  const fetchImpl = io.fetchImpl ?? fetch;
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(24));

  const server = createServer();
  let redirectUri = "";
  const redirect = await new Promise<{ code: string | null; problem: string | null }>((resolve, reject) => {
    const timer = setTimeout(() => resolve({ code: null, problem: "no answer came within the time allowed" }), io.timeoutMs ?? 5 * 60_000);
    server.on("request", (req, res) => {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        // a malformed request target ends nothing: answer it and keep waiting for the real redirect
        res.writeHead(400).end();
        return;
      }
      if (url.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      const wrongState = url.searchParams.get("state") !== state;
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      if (wrongState || (code === null && error === null)) {
        res.end("This is not the answer that was expected. You can close this tab.\n");
        return;
      }
      res.end(code === null ? "Google did not allow it. You can close this tab.\n" : "Google's answer has arrived. You can close this tab and look at the terminal to see whether sign-in worked.\n");
      clearTimeout(timer);
      resolve({ code, problem: code === null ? `Google answered ${/^[a-z_]{1,40}$/.test(error ?? "") ? error : "with an error"}` : null });
    });
    server.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      redirectUri = `http://127.0.0.1:${port}`;
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GMAIL_SCOPE,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        access_type: "offline",
        prompt: "consent",
      });
      io.out(`Open this address in a browser, signed in to the mailbox to read, and allow read-only access:\n${AUTH_URL}?${query}\n`);
      io.out(`Waiting for Google's answer on ${redirectUri} ...\n`);
    });
  }).finally(() => server.close());
  if (redirect.code === null) {
    io.err(`sign-in failed: ${redirect.problem}\n`);
    return 1;
  }

  // a deadline covers the exchange and the reading of its answer; a timeout says nothing of what came back
  let res: { status: number; ok: boolean };
  let parsed: unknown = null;
  try {
    const sent = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(io.exchangeTimeoutMs ?? 60_000),
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: redirect.code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }),
    });
    res = { status: sent.status, ok: sent.ok };
    const text = await sent.text();
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON
    }
  } catch {
    io.err("sign-in failed: Google's token endpoint did not answer in time\n");
    return 1;
  }
  const answer = (typeof parsed === "object" && parsed !== null ? parsed : {}) as { refresh_token?: unknown; error?: unknown };
  if (!res.ok) {
    const code = typeof answer.error === "string" && /^[a-z_]{1,40}$/.test(answer.error) ? answer.error : "no reason given";
    io.err(`sign-in failed: Google refused the code (HTTP ${res.status}, ${code})\n`);
    return 1;
  }
  if (typeof answer.refresh_token !== "string" || answer.refresh_token === "") {
    io.err("sign-in failed: Google sent no refresh token. Remove this app at https://myaccount.google.com/permissions and run the command again\n");
    return 1;
  }
  await writeSecretFile(paths.token, answer.refresh_token);
  io.out(`Signed in. The refresh token is saved in ${paths.token}.\n`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await signIn(process.argv.slice(2), {
    env: process.env,
    out: (l) => process.stdout.write(l),
    err: (l) => process.stderr.write(l),
  });
}
