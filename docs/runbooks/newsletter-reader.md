# The communique reader

The program that reads a Gmail mailbox, picks out the issues of the Master Melittologist weekly communique and sends each to Beeline, which shows them at `/programs/MM/communique`. How it works is in [the newsletters notes](../architecture/newsletters.md); this is what the owner of the mailbox does to set it up. It runs on a workstation, not on Fly. Nothing here is installed by the repository: the timer files below are text to copy, since the repository has no folder for such files.

Every command runs from the checkout of this repository on that workstation.

## 1. Make a Google OAuth client

The program signs in as the mailbox's owner with an OAuth client of type Desktop.

1. In the Google Cloud console, pick or make a project. Under APIs and Services, enable the Gmail API.
2. Under Google Auth Platform (the OAuth consent screen), set the audience to External if the mailbox is a personal Gmail account, and fill in the app name and your own address.
3. Set the publishing status to **In production**. While it says **Testing**, Google expires the refresh token seven days after you consent, and the reader would complain once a week ([Google's wording](https://support.google.com/cloud/answer/15549945): "Authorizations by a test user will expire seven days from the time of consent"; also [the OAuth overview](https://developers.google.com/identity/protocols/oauth2#expiration)). An app in production that Google has not verified shows an "unverified app" warning once, at consent; for one account the owner's own, choose Advanced, then continue. If the mailbox later belongs to a Workspace organisation, the audience can be Internal, which has neither the warning nor the seven days.
4. Under Clients, create a client of type **Desktop app** (the sign-in in step 3 does not work with a Web client: it listens on a port that is chosen when it runs, and a Web client accepts only redirect addresses registered in advance, so the redirect would not match), and use the Download JSON button on its page. The download holds the client id and the client secret; step 2 puts it in place with `put-secret`, so you do not copy either value by hand.

## 2. Put the settings and the secret in place

Everything lives in one folder of its own, `~/.config/beeline-gmail/`, and a secret is never one line among settings. **You type or paste no secret into any file yourself:** the client secret goes in with `put-secret`, and the refresh token is written by the sign-in command. **An AI session never creates, opens, moves or deletes these files**, and does not run these commands for you: run them in your own terminal.

| File | Holds | Written by |
| --- | --- | --- |
| `settings.env` | `NAME=value` lines that are not secret | you, with an editor |
| `api-key` | the OAuth client: Google's JSON download, or the bare client secret alone | you, with `put-secret` |
| `token` | the refresh token, alone | the sign-in command |

First the OAuth client. Put the JSON file you downloaded in step 1 where the program reads it, with `put-secret`, which writes it with mode 600 in a folder with mode 700 and shows nothing:

```sh
put-secret ~/.config/beeline-gmail/api-key < ~/Downloads/<the downloaded client file>.json
```

Then delete the download yourself (an AI session does not do it for you). The program takes `client_id` and `client_secret` from the file's `installed` object (`web` for a Web client). If you would rather keep only the bare client secret, run `put-secret ~/.config/beeline-gmail/api-key` and type it at the prompt; a file whose text does not start with `{` is read as that secret on one line, and then `GMAIL_CLIENT_ID` is needed in the settings.

Then the settings. Write `settings.env` by hand:

```sh
$EDITOR ~/.config/beeline-gmail/settings.env
```

```
NEWSLETTER_LIST_ID=<the list's List-Id, such as list-name.lists.example.org>
```

`NEWSLETTER_LIST_ID` is in the `List-Id` header of any message from the list ("View original" in Gmail shows it; the value is the part inside the angle brackets). Other settings, all optional: `BEELINE_ORIGIN` (default `https://melittologist.org`), `NEWSLETTER_SLUG` (default `communique`), `GMAIL_USER` (default `me`), `BEELINE_CURLRC` (default `~/.config/beeline/curlrc`, the Beeline staff key; its setup is in the secrets practice in the workbench repository) and `GMAIL_CLIENT_ID` (only for the bare-secret form; if the JSON is used and this is also set, the two must agree or the program refuses to run). A setting in the environment overrides the file. The program refuses to run if `GMAIL_CLIENT_SECRET` or `GMAIL_REFRESH_TOKEN` appears in the file or the environment, and says where that secret goes instead.

The program refuses a secret file that anyone else can read, a client file that is neither Google's JSON nor one line, JSON that does not parse or lacks `client_id` or `client_secret` (the message names the missing field and quotes nothing from the file), and a `token` file that is not one line. The files can be moved elsewhere with `BEELINE_GMAIL_SETTINGS`, `BEELINE_GMAIL_API_KEY_FILE` and `BEELINE_GMAIL_TOKEN_FILE`. An older single file, `~/.config/beeline/gmail-reader.env`, is no longer read at all; if you made one, delete it yourself once the new files work.

## 3. Sign in once

In your own terminal, not through an AI session:

```sh
pnpm newsletters:sign-in
```

It prints an address. Open it in a browser signed in to the mailbox and allow read-only access. Google sends the browser back to the command, which exchanges the code and writes the refresh token alone into `~/.config/beeline-gmail/token`. Nothing secret is printed. To read another mailbox later (one of Beeline's own), sign in as that account, with the same command and a client from its own project, and nothing else changes.

If Google sends no refresh token, remove the app at <https://myaccount.google.com/permissions> and run the command again.

## 4. Check, then load the back issues

```sh
pnpm newsletters:read --all --dry-run
```

This sends nothing. It prints a line for each message that would be sent or skipped and why, and a summary. Read it: about 127 issues are expected, from February 2024, and the other list mail (replies, conference notices) should appear as skipped. Before the first real send, the app must accept the senders: staff set the list with `PUT /api/v1/newsletters/communique/senders` (the addresses are not in the repository). A sender that is not on it comes back as `skipped ... refused sender`.

Then, once:

```sh
pnpm newsletters:read --all
```

The run is safe to repeat: the app answers a message it already has as `unchanged`. Look for lines that start `failed` (an issue whose pictures could not be made to fit, or that the app refused) and `files missing`, and for the exit status.

## Loading issues from downloaded messages

Some Google accounts (Advanced Protection, for one) refuse any unverified program access to Gmail ("Error 400: policy_enforced"), so steps 1 to 3 cannot be done for them. The reader can instead read message files you download from Gmail's web page. This needs none of the Gmail files: no `put-secret`, no sign-in, and the `api-key` and `token` files are not opened (it is no error if they are missing). All it needs is the settings file: make the folder with `mkdir -p -m 700 ~/.config/beeline-gmail` and write `~/.config/beeline-gmail/settings.env` by hand with one line, `NEWSLETTER_LIST_ID=<the list's List-Id>` (see step 2 for where to find it). It also needs the Beeline key unless you run with `--dry-run`.

1. In Gmail's web page, open a message of the list, open the three-dot menu at the top right of the message, and choose **Download message**. Gmail saves one `.eml` file (the raw message).
2. Put the files in a folder outside any checkout, such as `~/communique-eml/`. Only files whose names end in `.eml` are read, and only in that folder, not in folders inside it.
3. Dry run first:

   ```sh
   pnpm newsletters:read --eml ~/communique-eml --dry-run
   ```

   Each line names the file in square brackets at its end. Files are taken oldest first. A file that is not a message, or has no usable time, is `failed` with its file name; a second file holding the same Message-ID is `skipped` as a duplicate of the first; other files are counted as `ignored` in the summary.
4. Then send them:

   ```sh
   pnpm newsletters:read --eml ~/communique-eml
   ```

   It is safe to repeat: the app answers a message it has as `unchanged`.

**Where the files can come from besides the web page.** A mail program that keeps fetched messages as files is a source of such files. Evolution, for one, keeps each message as a file under `~/.cache/evolution/mail/<account>/folders/.../cur/`. Copy (never move) the files whose `List-Id` header names the list into the folder, giving each an `.eml` ending, and leave the originals where they are. Check the choice with the dry run.

The time an issue is shown to have been sent is the date in the message's topmost `Received:` header, which is when Gmail took the message. When that header is missing or has no usable date, the `Date:` header is used and the log line says so. There is no nine-day complaint for this kind of run. Everything else is as for Gmail: the same recognition, the one-hour wait, the pictures and the retries.

## 5. Install the timer

Copy these into `~/.config/systemd/user/`, changing the checkout's path:

`newsletter-reader.service`

```ini
[Unit]
Description=Send the communique's new issues to Beeline

[Service]
Type=oneshot
WorkingDirectory=%h/dev/beeline
# A user unit has no interactive shell, so it must be told where node and pnpm are. Put the
# folders that `command -v node` and `command -v pnpm` print in this PATH (they are often under
# ~/.nvm/versions/node/<version>/bin and ~/.local/share/pnpm), and name the version of Node
# that .nvmrc asks for. systemd looks for the ExecStart program without using this PATH, so the
# command goes through env, which does use it to find pnpm.
Environment=PATH=%h/.nvm/versions/node/<version>/bin:%h/.local/share/pnpm:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env pnpm newsletters:read
```

`newsletter-reader.timer`

```ini
[Unit]
Description=Check the mailbox for communique issues every hour

[Timer]
OnCalendar=hourly
RandomizedDelaySec=300
Persistent=true

[Install]
WantedBy=timers.target
```

Then reload, **start the service once by hand and read its journal before enabling the timer**, so that a wrong path or a missing file shows now and not at three in the morning:

```sh
systemctl --user daemon-reload
systemctl --user start newsletter-reader.service
journalctl --user -u newsletter-reader.service -e
```

When that shows a `summary:` line and none of the failures below, enable the timer:

```sh
systemctl --user enable --now newsletter-reader.timer
```

If the workstation is not logged in all the time, `loginctl enable-linger $USER` lets the timer run anyway.

## Reading the journal

```sh
journalctl --user -u newsletter-reader.service --since yesterday
```

Each run prints one line for each message sent, unchanged, waiting (not yet an hour old), skipped or failed, then a `summary:` line. The unit fails (exit status 1, and a line saying why) when:

- the newest issue seen is more than nine days old, or none is in the last 14 days;
- Gmail refused the token: run `pnpm newsletters:sign-in` again (and see step 1 if it keeps happening after a week);
- the app stayed down through the retries (the next hour sends it);
- a message failed or the app reported `files_missing`.
