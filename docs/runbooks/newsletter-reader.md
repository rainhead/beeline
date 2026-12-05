# The communique reader

The program that reads a Gmail mailbox, picks out the issues of the Master Melittologist weekly communique and sends each to Beeline, which shows them at `/programs/MM/communique`. How it works is in [the newsletters notes](../architecture/newsletters.md); this is what the owner of the mailbox does to set it up. It runs on a workstation, not on Fly. Nothing here is installed by the repository: the timer files below are text to copy, since the repository has no folder for such files.

Every command runs from the checkout of this repository on that workstation.

## 1. Make a Google OAuth client

The program signs in as the mailbox's owner with an OAuth client of type Desktop.

1. In the Google Cloud console, pick or make a project. Under APIs and Services, enable the Gmail API.
2. Under Google Auth Platform (the OAuth consent screen), set the audience to External if the mailbox is a personal Gmail account, and fill in the app name and your own address.
3. Set the publishing status to **In production**. While it says **Testing**, Google expires the refresh token seven days after you consent, and the reader would complain once a week ([Google's wording](https://support.google.com/cloud/answer/15549945): "Authorizations by a test user will expire seven days from the time of consent"; also [the OAuth overview](https://developers.google.com/identity/protocols/oauth2#expiration)). An app in production that Google has not verified shows an "unverified app" warning once, at consent; for one account the owner's own, choose Advanced, then continue. If the mailbox later belongs to a Workspace organisation, the audience can be Internal, which has neither the warning nor the seven days.
4. Under Clients, create a client of type **Desktop app**. Copy its client id and secret.

## 2. The credentials file

Make the folder and the file with only you able to read it, and put the lines in with an editor, so that no value goes through a command line or the terminal's output:

```sh
mkdir -p -m 700 ~/.config/beeline
touch ~/.config/beeline/gmail-reader.env
chmod 600 ~/.config/beeline/gmail-reader.env
$EDITOR ~/.config/beeline/gmail-reader.env
```

```
GMAIL_CLIENT_ID=<the client id>
GMAIL_CLIENT_SECRET=<the client secret>
NEWSLETTER_LIST_ID=<the list's List-Id, such as list-name.lists.example.org>
```

`NEWSLETTER_LIST_ID` is in the `List-Id` header of any message from the list ("View original" in Gmail shows it; the value is the part inside the angle brackets). Other settings, all optional: `BEELINE_ORIGIN` (default `https://melittologist.org`), `NEWSLETTER_SLUG` (default `communique`), `GMAIL_USER` (default `me`). A setting in the environment overrides the file. `BEELINE_GMAIL_ENV` names another file in place of the default path. The program refuses the file if anyone else can read it.

The Beeline key is the one in `~/.config/beeline/curlrc` (a staff key; its setup is in the secrets practice in the workbench repository). `BEELINE_CURLRC` names another file.

## 3. Sign in once

```sh
pnpm newsletters:sign-in
```

It prints an address. Open it in a browser signed in to the mailbox and allow read-only access. Google sends the browser back to the command, which exchanges the code and writes `GMAIL_REFRESH_TOKEN=...` into the file. Nothing secret is printed. To read another mailbox later (one of Beeline's own), sign in as that account, with the same command and a client from its own project, and nothing else changes.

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

## 5. Install the timer

Copy these into `~/.config/systemd/user/`, changing the checkout's path:

`newsletter-reader.service`

```ini
[Unit]
Description=Send the communique's new issues to Beeline

[Service]
Type=oneshot
WorkingDirectory=%h/dev/beeline
# A login shell finds node and pnpm the way a terminal does.
ExecStart=/bin/bash -lc 'pnpm newsletters:read'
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

Then:

```sh
systemctl --user daemon-reload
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
