# Visitor tool permissions

This setting decides which tools people other than the owner can use through a Bot. Ordinary Bots and AI Twin share one switch: Dashboard **Bot settings → Permissions & security → Visitor tool permissions**, stored as `guestToolPolicy` in `bots.json`.

| Mode | Value | What visitors can do |
|---|---|---|
| Off (unrestricted) | `off` | The same as the owner |
| Ask the owner (recommended) | `guarded` | Reads run at once; anything else sends the owner a private approval card and waits |
| Read-only tools | `readonly` | A fixed set of read tools, no shell and no approvals |

The owner is never restricted and works in a separate session that shares no process or context with visitors. The owner is the one declared for the Bot; without a declaration, only a sole administrator counts. If a Bot has several administrators and no declared owner, everyone is a visitor and approval cards go to the first administrator.

A turn that does not start from a chat message belongs to whoever it acts for:

- Scheduled tasks belong to the person who created or claimed them, document comments to their author, card buttons to whoever clicks.
- A session an administrator creates in the local Dashboard belongs to the owner.
- Outside events such as webhooks, workflow nodes, meetings, messages from other bots, and turns with no known person count as a visitor's.

Visitors cannot use the "next step" button of the owner's session.

A change applies to new sessions. An existing session keeps the permissions it was created with; the next message after a change goes to a new session.

Before going back to a Botmux version without **Ask the owner**, switch every Bot to one of the other two modes. Older versions do not know `guarded` and refuse to start when they read it, which also stops the other Bots in the same `bots.json`.

## Ask the owner

### Runs at once

- Reading files, listing directories and searching, for project files and ordinary system files.
- Read-only commands such as `cat`, `ls`, `rg`, `jq`, `git log/diff/show`, `ps` and `df` (plus read-only `gh` in internal chats), including pipes, `&&` and common redirections. Commands are parsed as shell syntax and every part is judged; this is not a prefix match.
- Web search, and public web pages in internal chats.
- Read-only MCP tools an administrator has listed; see [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md).

### Needs approval

- Writing or editing files, running tests, builds or scripts.
- Reading what may hold secrets or private data: `.env`, `~/.ssh`, `~/.aws`, browser and chat application data, shell history, session records of other CLIs. Searching a directory that contains such files counts too.
- Environment variables, internal addresses, unlisted MCP tools, messages to other chats.
- Commands too complex to judge.

The card is sent to the owner in private. It shows who asked, from which chat, what they wrote, why it needs a decision, and the full content. If the content is too long to show in full, no card is sent and the call is refused. The owner can allow it once or decline; ordinary requests also offer "allow similar ones for this turn", which does not extend to sub-agents. Deleting, force-pushing, deploying and reading secrets are always decided one at a time.

The chat gets one notice that the owner has been asked. An AI Twin that replies as the owner stays silent about it.

A request expires, and its card can no longer approve anything, after 30 minutes, when the visitor sends another message, when the session restarts or closes, or when the Bot changes owner. A turn can ask at most 20 times. Once a request has waited 30 minutes without an answer, later ones in that turn are refused at once. After a Botmux restart, a call that is still waiting sends a new card.

### Always refused

Botmux's own configuration, credentials and session data are never available to visitors, not even with approval.

### Support by CLI

| CLI | How it is enforced |
|---|---|
| Claude Code, Codex, Codex App, TraeX, Antigravity | Checked before every tool call, including calls made by sub-agents |
| Grok, OpenCode, Pi, Oh My Pi | Checked before every tool call; visitors cannot start sub-agents |
| Other CLIs, and Bots with a wrapper command (`wrapperCli`) or a custom launch mode | No usable hook, so visitors run in the file sandbox: read-only workspace, no host credentials. No approval cards; writes simply fail. The same applies when a session falls back to such a CLI after running out of quota |
| Remote backends (Riff, Mojo, remote runner), Bots attached to a running server | Not supported: tools run elsewhere, or the server was started without the guard |

The Dashboard shows which one applies. If the check crashes, times out or returns something unexpected, the call does not run.

So that the check cannot be bypassed, visitor sessions differ in a few ways:

- Codex and TraeX run without background memory, Codex without interactive background terminals, Codex App without its built-in browser.
- Codex and TraeX do not ask whether each hook is trusted, so hooks that come with the project run too.
- Claude Code's simple and safe modes and OpenCode's pure mode skip hooks, so they have no effect in visitor sessions.
- Visitors can use CLI commands that change no settings, such as `/compact`, `/clear`, `/cost` and `/diff`. Others reach the model as plain text.
- `@path` in a message is not expanded when it points at a sensitive file.
- It cannot be combined with a runtime plugin; the launch fails with an error.

### Together with the file sandbox

The two are independent. The file sandbox limits what a process can see; this setting decides which visitor actions need the owner. Turning on approvals leaves the sandbox setting alone. In a sandbox without network access the owner cannot be reached, so anything that needs approval is refused. The machine-wide `BOTMUX_SANDBOX=scratch` conflicts with CLIs that rely on the file sandbox, and those sessions refuse to start.

## Read-only tools

Supported by Claude Code and Codex App only. See [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md) for the exact boundary. Choose it when visitors must never trigger a write and you do not want approval requests.

## Secrets in replies

A Bot set to approvals or read-only tools checks the text it sends to Lark and replaces what looks like a credential with `[REDACTED]`: private keys, common platform tokens, JWTs, `Authorization` and `Cookie` headers, passwords in URLs, and pairs such as `password=…`. This covers messages, cards, streaming updates, thinking, document comments and long-reply attachments, in the owner's sessions as well. Approval cards sent to the owner keep the original text.

It only recognises secrets with a known shape. Paraphrased content, images and uploaded files are not checked.

## What it does and does not protect against

It keeps visitors from talking the Bot into reading what they should not see, or into changing the owner's machine and accounts. Its limits:

- It checks before the CLI calls a tool; it is not operating-system isolation. Once the owner allows a program such as a test script, what that program does is no longer checked. Turn on the file sandbox to limit that as well.
- Visitor sessions in meetings cannot send approval cards; what would need one is refused.
- Visitors can read ordinary project files, even those not meant for sharing. Use `deny` rules in the file sandbox to hide a directory.
- Whoever can change the owner's CLI installation or global configuration can also remove the guard. If an organisation policy makes Grok run managed hooks only, the guard does not take effect and Botmux cannot detect it.

## Configuration

```json
{ "guestToolPolicy": "guarded" }
```

- Without this field the mode is derived from older fields, so existing Bots behave as before.
- From strict to open: `readonly`, `guarded`, `off`. Moving towards open needs confirmation.
- `readonly` also sets `sandbox` to `readonly`; choosing another mode clears it.
- The old value `tiered` is read as `readonly` and can no longer be written.
