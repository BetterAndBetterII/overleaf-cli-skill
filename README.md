# overleaf-cli-skill

An agent skill and command-line tool for working with [Overleaf](https://www.overleaf.com) projects from a terminal. It works with Claude Code, Codex and any other agent that can run shell commands.

It signs in with your browser's Overleaf session cookie, so you don't need an API key or Git integration. That means it also works on the free plan and with Google / ORCID / institutional SSO accounts, and with self-hosted Overleaf Community Edition / Server Pro.

> [!NOTE]
> This is an unofficial tool. It is not affiliated with Overleaf. It uses the same private web endpoints as the Overleaf editor, so a change on Overleaf's side can break it.

[中文：如何获取 Cookie](#中文如何获取-cookie)

## What it can do

| Area | Commands |
|---|---|
| Projects | list, get, create, clone, rename, archive / unarchive, trash / restore, delete, download as ZIP |
| Files | list the tree, read, download, write text (through Overleaf's real-time OT channel), upload new binaries, mkdir, rename, move, delete one or many, prune files no document references |
| Review comments | list with document path and quoted text, add on an exact quote, reply, edit, resolve / reopen, change the quoted text while keeping the thread, delete |
| Compile | compile, then save the PDF and/or log; stop; clear the cache |
| History | current version, labelled checkpoints, list versions and labels, download, revert a file or the whole project |
| Other | project chat, project settings, tags, and a raw `api` call for endpoints that have no typed command yet |

Every command prints one JSON value, so agents and scripts can parse the result. `--pretty` makes it easier for people to read.

### Safety features

Overleaf documents are often edited by several people at once, and an agent that overwrites a file can quietly delete collaborators' work or reviewers' comments. The CLI has guards against this:

- **Writes go through OT** with version checks, the same way the web editor writes. A whole file is never replaced in one blind upload.
- **A labelled history checkpoint is created before each real change.** The command returns the checkpoint version so you can roll back.
- **Review comments are protected.** `file write` refuses diffs that touch commented text, then checks that every thread kept its quoted text and resolved state. To change commented text, use `comment replace`, which moves the comment range in the same update.
- **`upload` refuses to overwrite an existing file**, because replacing an entity can detach its review metadata.
- **Destructive and raw-mutation commands need `--yes`.** `file delete` and `file prune` label history first and return the `history revert-file` commands that restore each deleted file. `file prune` is a dry run unless `--yes`.
- `SKILL.md` and `references/safe-edit-sop.md` give the agent a remote-first workflow: pull the current remote document, merge only the intended changes, and pull again right before writing.

## Requirements

- Node.js 20 or newer (tested on 24 and 26)
- `git`, because `npm ci` fetches one dependency (Overleaf's fork of socket.io-client) from GitHub
- An Overleaf account that you can sign in to from a browser

## Install

### As a Claude Code skill

```bash
git clone https://github.com/BetterAndBetterII/overleaf-cli-skill.git ~/.claude/skills/overleaf
cd ~/.claude/skills/overleaf
npm ci
npm link          # puts the `overleaf` command on your PATH
```

### As a Codex skill

```bash
git clone https://github.com/BetterAndBetterII/overleaf-cli-skill.git ~/.codex/skills/overleaf
cd ~/.codex/skills/overleaf
npm ci
npm link
```

If `npm link` needs root on your machine, link the script yourself instead:

```bash
mkdir -p ~/.local/bin
ln -sf "$PWD/scripts/overleaf.js" ~/.local/bin/overleaf   # make sure ~/.local/bin is on PATH
```

Check the install:

```bash
overleaf --help
npm test          # optional: runs the offline unit tests
```

The agent finds the skill through `SKILL.md`. Start a new agent session after installing so it loads.

## Get your session cookie

The CLI needs the value of one cookie from a browser that is signed in to Overleaf.

| Server | Cookie name |
|---|---|
| overleaf.com | `overleaf_session2` |
| Self-hosted Overleaf (recent versions) | usually `overleaf.sid` |
| Self-hosted Overleaf / ShareLaTeX (older versions) | usually `sharelatex.sid` |

The cookie is **HttpOnly**, so `document.cookie` in the console won't show it. Read it from the developer tools instead.

### Chrome, Edge, Brave, Arc

1. Sign in at <https://www.overleaf.com> and open your project list.
2. Press `F12` (macOS: `⌥⌘I`) to open DevTools.
3. Open the **Application** tab. If you can't see it, it's under `»`.
4. In the left sidebar, open **Storage → Cookies → https://www.overleaf.com**.
5. Click the `overleaf_session2` row and copy the whole **Value**. It usually starts with `s%3A`.

### Firefox

1. Sign in and open the project list.
2. Press `F12` (macOS: `⌥⌘I`) and open the **Storage** tab.
3. Open **Cookies → https://www.overleaf.com**, select `overleaf_session2`, and copy the value from the panel on the right. Double-clicking the cell also works.

### Safari

1. Turn on the developer menu: **Safari → Settings → Advanced → Show features for web developers**.
2. Sign in, open the project list, and press `⌥⌘I`.
3. Open the **Storage** tab → **Cookies** → `www.overleaf.com`, and copy the value of `overleaf_session2`.

### Copy the whole Cookie header instead

This works in any browser and on any self-hosted server, even if you don't know the cookie's name:

1. Open DevTools → **Network** tab, then reload the project list page.
2. Click the first request (`project`).
3. Under **Request Headers**, find `Cookie:` and copy everything after `Cookie: `.
4. Put it in `OVERLEAF_COOKIE` instead of `OVERLEAF_SESSION2` (see below).

### Tips

- **Copy the value exactly as shown.** Keep the `s%3A…` URL-encoding and don't trim it.
- **Logging out ends the session.** If you click *Log out* in that browser, the cookie stops working. To keep a separate session for the CLI, sign in from a private / incognito window, copy the cookie, and close the window without logging out.
- Sessions also expire after a while. When `overleaf auth check` fails (exit code `2`), get a fresh cookie.

## Configure

Pass the cookie through the environment. Don't put it in command arguments, because they end up in shell history and process lists.

```bash
# overleaf.com: only the value of overleaf_session2
export OVERLEAF_SESSION2='s%3A...'
overleaf auth check --pretty
```

If it works, you'll see your user ID and email. If it fails, you'll see something like `{"error":"Session authentication failed with HTTP 302."}` and the exit code is `2`.

Other ways to sign in:

```bash
# A complete Cookie header copied from the Network tab
export OVERLEAF_COOKIE='overleaf_session2=s%3A...; other=...'

# Self-hosted server, with a raw cookie value
export OVERLEAF_SESSION2='s%3A...'
overleaf auth check --base-url https://latex.example.com --cookie-name overleaf.sid

# Read the cookie from a file instead of the environment
#   (a raw value or a full Cookie header both work)
umask 077; printf '%s' 's%3A...' > ~/.config/overleaf-session
overleaf auth check --session-file ~/.config/overleaf-session
```

If more than one is set, the CLI uses `--session-file` first, then `OVERLEAF_COOKIE`, then `OVERLEAF_SESSION2`. A value that contains `=` is treated as a full Cookie header. Any other value is sent as `<cookie-name>=<value>`, and the cookie name defaults to `overleaf_session2`.

To keep the cookie out of your shell config, store it in your password manager or in a `chmod 600` file and load it when you need it. For example: `export OVERLEAF_SESSION2="$(cat ~/.config/overleaf-session)"`.

## Usage

```bash
overleaf project list --pretty
overleaf file list "My Paper" --pretty                 # an exact project name or a 24-character ID
overleaf file read "My Paper" main.tex --raw > /tmp/main.remote.tex

# Edit a copy, then write it back through OT (a checkpoint is created first)
overleaf file write "My Paper" main.tex --from /tmp/main.edited.tex

# Review comments
overleaf comment list "My Paper" --include-resolved --pretty
overleaf comment add "My Paper" main.tex --quote 'exact sentence' --content 'Please cite this.'
overleaf comment reply "My Paper" THREAD_ID --content 'Done, thanks.'
overleaf comment replace "My Paper" THREAD_ID --content 'reworded sentence'

# Compile and save the PDF and log from the same build
overleaf compile run "My Paper" --root main.tex --pdf-output paper.pdf --log-output output.log

# Rename and clean up files (owners and "Can edit" collaborators)
overleaf file rename "My Paper" figures/fig_v3.pdf overview.pdf
overleaf file delete "My Paper" figures/old1.pdf figures/old2.pdf --yes
overleaf file prune "My Paper" --root main.tex --root supplementary.tex          # dry run
overleaf file prune "My Paper" --root main.tex --root supplementary.tex --only 'figures/*' --yes

# History
overleaf history checkpoint "My Paper" --comment 'Before revision batch'
overleaf history list "My Paper"
overleaf history revert-file "My Paper" main.tex --version 1234 --yes
```

Run `overleaf --help` for the full command list. `references/api.md` describes the protocol (endpoints, the comment model, OT updates, compile artifacts) and the raw `overleaf api` escape hatch.

### Using it from an agent

Once the skill is installed and `OVERLEAF_SESSION2` is set in the environment the agent runs in, you can just ask:

- "List my Overleaf projects."
- "Pull all unresolved review comments on *My Paper* and summarise what reviewers asked for."
- "Fix the typo the reviewer pointed out in section 3, reply on the thread, and resolve it after the paper compiles."
- "Compile *My Paper* and tell me why it fails."
- "Which figures in *My Paper* are no longer used by main.tex or the supplement? Delete them after I confirm."

`SKILL.md` tells the agent to pull before editing, to keep replies idempotent (edit its own earlier reply instead of posting duplicates), and to ask before running anything destructive.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. The result is on stdout as JSON. |
| `1` | Command or protocol error. The error is on stderr as JSON. |
| `2` | Authentication failed. Get a fresh cookie. |

## Security

**Your session cookie gives full access to your Overleaf account, just like your password.** Anyone who has it can read, edit and delete all your projects.

- Never commit it, paste it into an issue, or share it in a chat. `.gitignore` already excludes `.env` and session files.
- Pass it to the CLI only through the environment or a private file. The CLI never prints it.
- If it leaks, click **Log out** in the browser where you copied it. That ends the session. Then sign in again for a new cookie.

## Repository layout

```
SKILL.md                     instructions the agent reads
agents/openai.yaml           display metadata for Codex
references/api.md            protocol and command reference
references/safe-edit-sop.md  remote-first edit and comment-preserving procedure
scripts/overleaf.js          the CLI (single file)
scripts/overleaf.test.js     offline unit tests (npm test)
```

## 中文：如何获取 Cookie

这个工具用浏览器里 Overleaf 的登录 Cookie 来认证，不需要 API Key，免费账号、Google / ORCID / 学校统一认证登录的账号都能用。

1. 在浏览器里登录 <https://www.overleaf.com>，打开项目列表页。
2. 按 `F12`（Mac 上是 `⌥⌘I`）打开开发者工具。
3. Chrome / Edge 选 **Application（应用）→ Storage → Cookies → https://www.overleaf.com**。Firefox 选 **存储（Storage）→ Cookie**。Safari 要先在「设置 → 高级」里勾选「显示网页开发者功能」，再在检查器里选「储存空间 → Cookie」。
4. 找到名为 `overleaf_session2` 的一行，复制它的「值」（一般以 `s%3A` 开头），原样复制，不要解码。
5. 在终端里：

   ```bash
   export OVERLEAF_SESSION2='复制的值'
   overleaf auth check --pretty
   ```

   输出里有你的用户 ID 和邮箱，就说明成功了。

注意：

- 这个 Cookie 是 HttpOnly 的，在控制台里用 `document.cookie` 看不到，只能在上面说的位置找。
- **在这个浏览器里点「退出登录」，这个 Cookie 就失效了。** 想让 CLI 一直能用，可以开无痕窗口登录、复制 Cookie 后直接关掉窗口，不要点退出登录。Cookie 过一段时间也会过期，`auth check` 返回退出码 2 时重新取一个。
- 自建的 Overleaf 服务器 Cookie 名一般是 `overleaf.sid` 或 `sharelatex.sid`，要加上 `--base-url https://你的服务器 --cookie-name overleaf.sid`。不确定名字的话，可以在「网络（Network）」面板里刷新页面，点第一个请求，把请求头里 `Cookie:` 后面的整段复制到 `OVERLEAF_COOKIE` 环境变量里。
- **这个 Cookie 等于你的账号密码**，不要提交到仓库、贴进 issue 或发到群里。泄露了就在那个浏览器里退出登录让它失效。
