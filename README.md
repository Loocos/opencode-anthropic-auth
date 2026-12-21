# OpenCode Anthropic Auth Plugin

An [OpenCode](https://github.com/anomalyco/opencode) plugin that provides Anthropic OAuth authentication, enabling Claude Pro/Max users to use their subscription directly with OpenCode.

> [!NOTE]
> This package (`opencode-anthropic-auth-loocos`) is a fork of the upstream
> [`@ex-machina/opencode-anthropic-auth`](https://github.com/ex-machina-co/opencode-anthropic-auth)
> that adds **multiple-account support with automatic failover**. It is published
> independently and is not affiliated with the upstream maintainers.

> [!IMPORTANT]
> If you are seeing issues, please try to `rm -rf ~/.cache/opencode` and check your `opencode.json` config to make sure you're on the latest version.
>
> Try this FIRST before making an Issue. Thanks!

## Usage

The same package works with **OpenCode V1** and **OpenCode V2** — no separate
install. Add it to your OpenCode configuration:

**OpenCode V2** (`plugins`, plural):

```json
{
  "plugins": ["opencode-anthropic-auth-loocos"]
}
```

**OpenCode V1** (`plugin`, singular):

```json
{
  "plugin": ["opencode-anthropic-auth-loocos"]
}
```

> [!NOTE]
> OpenCode V2 normalizes a V1 `"plugin"` entry automatically, so an existing
> config keeps working after the upgrade. See
> [Upgrading to OpenCode V2](#upgrading-to-opencode-v2) for what changes.

> [!TIP]
> It is STRONGLY advised that you pin the plugin to a version. This will keep you from getting automatic updates; however, this will protect you from nefarious updates.
>
> This holds true for ANY OpenCode plugin. If you do not pin them, OpenCode will automatically update them on startup. It's a massive vulnerability waiting to happen.

#### Example of pinned version

```json
{
  "plugins": ["opencode-anthropic-auth-loocos@1.15.0"]
}
```

> [!IMPORTANT]
> OpenCode V2 needs **1.14.0 or newer** — older versions only contain the V1
> implementation and fail to load in V2. A bare package name stays on whatever
> version V2 first installed, so pin `@1.15.0` (or run `opencode plugin update`).

## Authentication Methods

The plugin provides these authentication options:

- **Claude Pro/Max** - OAuth flow via `claude.ai` for Pro/Max subscribers. Uses your existing subscription at no additional API cost.
- **Claude Pro/Max (this project only)** - A separate subscription for the current project.
- **ChatGPT (this project only)** - Sign in with a ChatGPT subscription for the current project. *(V2 only.)*
- **Create an API Key** - OAuth flow via `console.anthropic.com` that creates an API key on your behalf. *(V1 only.)*
- **Manually enter API Key** - Standard API key entry for users who already have one. *(In V2 this is OpenCode's built-in Anthropic "API key" method.)*

## Upgrading to OpenCode V2

OpenCode V2 replaced the V1 plugin API (auth loaders and a custom `fetch`) with
integrations, stored credentials and session hooks. The plugin ships both
implementations in one package; OpenCode picks the right one. In V2:

- **For global use**, sign in with `opencode auth login` → *Anthropic* → **Claude Pro/Max**
  (or from the desktop/TUI provider settings). Your V1 Claude login is
  carried over by OpenCode's own migration, so you don't need to sign in again.
- **Every Claude account is a regular OpenCode credential**, labeled by its
  email. You can see, switch (`opencode auth switch`) and remove
  (`opencode auth logout`) them in OpenCode itself — there is no separate
  `accounts.json` pool in V2. Signing in again with another Claude account adds
  it to the failover pool.
- **Your V1 account pool is imported once, automatically.** On first start the
  plugin copies the extra accounts from `accounts.json` into OpenCode (skipping
  ones OpenCode already has) and keeps your active account active. To opt out,
  load the plugin with an option:

  ```jsonc
  {
    "plugins": [
      { "package": "opencode-anthropic-auth-loocos", "options": { "importV1Accounts": false } }
    ]
  }
  ```

- **Global failover works the same way** (same triggers, cooldowns, last-resort
  retries); a working account is promoted by making it OpenCode's *active*
  credential. OpenCode refreshes tokens itself (through this plugin), and an
  account whose sign-in Claude rejected is flagged in OpenCode's UI as needing
  a new sign-in.
- To keep subscriptions separate, use [Per-Project Account](#per-project-account) instead.

> [!WARNING]
> Don't keep using V1 and V2 side by side with the same Claude accounts. Claude
> rotates refresh tokens on every refresh, so whichever installation refreshes
> first logs the other one out of that account (it then shows up as needing a
> new sign-in).

## Multiple Accounts & Automatic Failover

You can authenticate multiple Claude Pro/Max accounts and have the plugin
automatically switch between them when one runs out of usage.

### Adding accounts

There is **no separate "add account" option** — failover is transparent. Just
sign in with **Claude Pro/Max** as many times as you like:

1. Sign in via **Claude Pro/Max** (this becomes your primary account).
2. To add more accounts, run **Claude Pro/Max** again and log in with a
   *different* Claude account. Each login is saved to the account pool (labeled
   by email) and becomes the current primary. Repeat for as many accounts as
   you want.

> [!IMPORTANT]
> Failover only helps across **distinct** Claude accounts — multiple logins of
> the *same* account share one usage quota. The plugin deduplicates by email, so
> re-logging into an account you've already added just refreshes that entry
> rather than creating a useless duplicate. Make sure you log in with genuinely
> different Claude accounts.

### How failover works

On every request the plugin builds an ordered list of candidate accounts and
tries them in turn:

1. Your primary (OpenCode) account first.
2. Then each additional account that isn't currently cooling down.
3. Then, as a **last resort**, accounts that *are* cooling down — so the
   session never stalls waiting for a human while an account might still work.

Failover triggers when a request fails in any of these ways:

- An HTTP error status: `429` (rate limit), `401`/`403` (auth), or `529`
  (overloaded).
- A **token refresh failure** such as `invalid_grant` (a logged-out / rotated
  refresh token). This is treated as that account being unavailable — the
  plugin moves on to the next account instead of surfacing the error.
- **An error *inside* a `200 OK` streaming response.** Claude Pro/Max usage
  limits frequently come back as HTTP 200 with an `error` event in the SSE
  stream (e.g. `rate_limit_error`), not as a `429`. The plugin inspects the
  stream up to the point real content begins — so even an error that arrives a
  few events in (after `message_start`) triggers failover. This is the common
  "my account got restricted mid-session" scenario.

The exhausted account is put on a cooldown (respecting any `Retry-After`
header) and the same request is transparently retried on the next account. An
error is only surfaced to you once **every** account has failed.

**Self-healing primary:** when a non-primary account serves a request because
the primary failed (e.g. the primary's refresh token died), that working
account is promoted into OpenCode's own credential slot. Subsequent requests
then start from a healthy account instead of retrying the dead primary every
time.

Access tokens are refreshed per account, and rotated refresh tokens are
persisted automatically. Cooldowns expire on their own, so an account becomes
available again after its rate-limit window passes. An account whose refresh
token is permanently invalid (e.g. logged out elsewhere) is cooled down for an
hour so it stops being retried on every request.

### Account labels (email)

Each account is labeled with its Claude **email address** so you can tell them
apart. The email is captured from the OAuth token response at login, or looked
up from Anthropic's profile endpoint (`GET /api/oauth/profile`, the
`user:profile` scope) when the token response doesn't include it. Accounts that
predate this feature are labeled automatically the first time they successfully
serve a request. The email is stored as `email`/`label` in `accounts.json` and
shown in the debug logs below.

### Debugging failover

Set `ANTHROPIC_FAILOVER_DEBUG=1` to log candidate selection and failover
decisions to stderr, e.g.:

```
[anthropic-failover] request: 3 candidate account(s) [ 'primary', 'alice@example.com', 'bob@example.com' ]
[anthropic-failover] account primary: stream error → failover
[anthropic-failover] account alice@example.com: OK → promoted to primary
```

### Where accounts are stored

> [!NOTE]
> This section describes **OpenCode V1**. In V2, accounts are ordinary
> OpenCode credentials (see [Upgrading to OpenCode V2](#upgrading-to-opencode-v2));
> the file below is only read once, to import your V1 pool.

Accounts are stored in a plugin-owned JSON file (mode `0600`):

- `$ANTHROPIC_ACCOUNTS_PATH` if set, otherwise
- `$XDG_DATA_HOME/opencode-anthropic-auth/accounts.json`, otherwise
- `~/.local/share/opencode-anthropic-auth/accounts.json`

Each entry records the account's `email` (used as its `label`), its OAuth
tokens, any `cooldownUntil` timestamp, and a `primary: true` flag on the single
account currently held in OpenCode's credential slot (the one tried first). For
example:

```json
{
  "version": 1,
  "accounts": [
    { "id": "…", "label": "alice@example.com", "email": "alice@example.com", "primary": true,  "refresh": "…", "access": "…", "expires": 1788… },
    { "id": "…", "label": "bob@example.com",   "email": "bob@example.com",                       "refresh": "…", "access": "…", "expires": 1788…, "cooldownUntil": 1788… }
  ]
}
```

To remove an account, delete its entry from that file (or delete the file to
reset the pool). The account marked `primary` mirrors OpenCode's own credential
store and updates automatically as accounts rotate.

## Per-Project Account

### OpenCode V2: ChatGPT and Claude

Available in **1.15.0**. In OpenCode Desktop 2.6.6 (GUI contract 1.22), enable
**Claude project sign-in** under **Settings → Extensions → Plugins**. The GUI
part needs `server-write` to start, complete and cancel a local OpenCode sign-in.

1. Open a local project. Click **+ Claude** on the composer toolbar or select
   **+ → Connect Claude to this project** in the composer menu.
2. Check the project name and sign in to Claude in your browser. Paste the
   complete code into the masked sign-in dialog. Keep the same project open.
3. Choose a Claude model in the model picker. The toolbar also works when the
   picker has no connection button.

The GUI sends the code to the local OpenCode server for that project. It does
not save credentials or change the global login. Use the built-in integration
picker for ChatGPT, remote projects, older clients, or if you prefer to leave
the GUI part disabled.

From the project, open `/connect` or `opencode auth login`. Choose **ChatGPT (this
project only)** or **Claude Pro/Max (this project only)**, check the project name
and sign in with the intended company account. These are separate entries in the
integration picker, not methods on the shared OpenAI and Anthropic entries.
Select the usual `openai/...` or `anthropic/...` model. Claude Agent uses a
separate Claude Code login and isn't managed by these entries.

V2 stores credentials in its own database under separate integrations keyed by
the absolute worktree root (or project directory outside Git). Subdirectories
of a worktree share the login. Other clones, linked worktrees and moved projects
need their own login. No tokens are written to the checkout. The active project
account is the only one used, even on refresh failure or a rate limit. Switch or
remove it via the matching project entry in `/connect`.

By default, providers without a project login use the global account. To prevent
this even before signing in or after removing the last project account, list
absolute company directories in `projectOnlyRoots`. This also hides the shared
OpenAI, Anthropic and Claude Agent entries there. Each project under a root signs in separately.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "file:///D:/tools/opencode-anthropic-auth",
    "options": {
      "projectOnlyRoots": ["D:/work/company-a", "D:/work/company-b"],
      "importV1Accounts": false
    }
  }]
}
```

If the V1 project file below exists, V2 requires a new Claude project login
instead of silently using the global subscription. It does not import that file.
`importV1Accounts` controls only the old **global** failover pool.

### OpenCode V1: Claude only

A project can use its **own** Claude account instead of your global login — for
example a work project billed to a work subscription while everything else uses
your personal one.

If `<project>/.opencode/anthropic-auth.json` exists, every request made from
that project uses the account(s) in it. If it doesn't exist, the global login
(and the account pool above) is used exactly as before.

#### Adding a project account

Run the **Claude Pro/Max (this project only)** login method from inside the
project (`/connect` or `opencode auth login`, then pick **Anthropic**). The
login is written to the project's `.opencode/anthropic-auth.json` and your global
login is left unchanged. Run it again with a different Claude account to add a
second project account; the most recent login is tried first.

The file is created at the git worktree root (or the folder OpenCode was started
in, outside a git repo), and the plugin adds it to `.opencode/.gitignore` so the
tokens can't be committed by accident. If you create or copy the file yourself,
**make sure it is git-ignored.**

You can also create the file by hand. It uses the same format as the global
`accounts.json` (see [Where accounts are stored](#where-accounts-are-stored)) —
copy an entry from there, or write one with a valid `refresh` token:

```json
{
  "version": 1,
  "accounts": [
    { "id": "work", "label": "me@work.com", "email": "me@work.com", "refresh": "…", "access": "", "expires": 0 }
  ]
}
```

A subfolder's own `.opencode/anthropic-auth.json` takes precedence over the one
at the worktree root. The file is checked on every request, so adding or
deleting it takes effect without restarting OpenCode. To go back to the global
login for a project, delete the file.

#### How it behaves

- **Pinned, no fallback.** A project with an auth file only ever uses the
  accounts in that file. If they are all rate-limited or fail, the error is
  surfaced rather than silently falling back to a global account — so a project
  can't bill the wrong subscription. Failover still works *between* accounts
  listed in the same project file. If the file exists but contains no valid
  accounts, requests fail with an error naming the file.
- **Global is untouched.** Token refreshes, cooldowns and failover are saved to
  the project file only; OpenCode's global credential and `accounts.json` are
  not read or modified for those requests.
- **Keep a global Claude Pro/Max login too.** The plugin only takes over
  requests while OpenCode's global `anthropic` credential is a Claude Pro/Max
  login (not an API key); the project file then overrides it for that project.
  If no global login is known, the V1 project-only method fails instead of
  exposing the new credentials globally. V2 has no such prerequisite.

## Configuration

The plugin supports the following environment variables:

| Variable                          | Description                                                                                                                                                                                 |
|-----------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `ANTHROPIC_BASE_URL`              | Override the API endpoint URL (e.g. for proxying). Must be a valid HTTP(S) URL.                                                                                                             |
| `ANTHROPIC_INSECURE`              | Set to `1` or `true` to skip TLS certificate verification. Only effective when `ANTHROPIC_BASE_URL` is also set.                                                                            |
| `ANTHROPIC_ACCOUNTS_PATH`         | Override the path to the (V1) multi-account store file. Defaults to `$XDG_DATA_HOME/opencode-anthropic-auth/accounts.json` (or `~/.local/share/...`).                                       |
| `ANTHROPIC_FAILOVER_DEBUG`        | Set to `1` or `true` to log multi-account candidate selection and failover decisions to stderr.                                                                                             |

## How It Works

For Claude Pro/Max authentication, the plugin:

1. Initiates a PKCE OAuth flow against Anthropic's authorization endpoint
2. Exchanges the authorization code for access and refresh tokens
3. Automatically refreshes expired tokens (per account)
4. Injects the required OAuth headers and beta flags into API requests
5. Sanitizes the system prompt for compatibility (see below)
6. Zeros out model costs (since usage is covered by the subscription)
7. Automatically fails over to another authenticated account when one is
   rate-limited or exhausted (see [Multiple Accounts & Automatic Failover](#multiple-accounts--automatic-failover))

### System Prompt Sanitization

The Anthropic API for Max subscriptions has specific requirements for the system prompt to identify as Claude Code. The plugin rewrites the system prompt on each request using an **anchor-based** approach that minimizes what gets changed:

1. **Identity swap** — The OpenCode identity line (V1: "You are OpenCode…", V2: "You are an AI agent running in OpenCode…") is removed and replaced with the Claude Code identity.
2. **Paragraph removal by anchor** — Any paragraph containing a known URL anchor (e.g. `github.com/anomalyco/opencode`, `opencode.ai/docs`) is removed entirely. This is resilient to upstream rewording — as long as the anchor URL appears somewhere in the paragraph, the removal works regardless of surrounding text changes.
3. **Inline text replacements** — Short branded strings inside paragraphs we want to keep are replaced (e.g. "OpenCode" → "the assistant" in the professional objectivity section).

Everything else in the system prompt is preserved: tone/style guidance, task management instructions, tool usage policy, environment info, skills, user/project instructions, and file paths containing "opencode". The sanitized system prompt is structured as three blocks in `system[]`: the billing header, the Claude Code identity line, and the remaining system content.

## Development

### Local Testing

Use `bun run dev` to test plugin changes locally without publishing to npm:

```bash
bun run dev
```

This does three things:

1. Builds the plugin
2. Symlinks the build output into `.opencode/plugins/` so OpenCode loads it as a local plugin
3. Starts `tsc --watch` for automatic rebuilds on source changes

After starting the dev script, restart OpenCode in this project directory to pick up the local build. Any edits to `src/` will trigger a rebuild — restart OpenCode again to load the new version.

Ctrl+C stops the watcher and cleans up the symlink. If the process was killed without cleanup (e.g. `kill -9`), you can manually remove the symlink:

```bash
bun run dev:clean
```

> [!NOTE]
> If you have the npm version of this plugin in your global OpenCode config, both will load. The local version takes precedence for auth handling.

### Publishing

This project uses [changesets](https://github.com/changesets/changesets) for versioning and publishing. See the [changeset README](.changeset/README.md) for more details.

```bash
bun change          # create a changeset describing your changes
```

When changesets are merged to `main`, CI will automatically open a release PR. Merging that PR publishes to npm.

## License

MIT
