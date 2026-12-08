---
name: overleaf
description: Operate Overleaf through the session-authenticated `overleaf` CLI. Use when Codex needs to list, inspect, create, rename, archive, trash, restore, delete, clone, or download Overleaf projects; list, read, create, upload, edit, move, rename, or delete project files, or prune files no document references; pull, add, reply to, edit, resolve, reopen, or delete Review comments; compile LaTeX; inspect history and labels; use project chat, settings, or tags; or work with an Overleaf/ShareLaTeX instance using an `overleaf_session2` or `sharelatex.sid` cookie.
---

# Overleaf

Use the global `overleaf` command. It emits JSON unless reading raw file content.

## Authenticate

Read the session from the environment. Never place it in a command argument, source file, skill file, or output.

```bash
export OVERLEAF_SESSION2='<cookie value>'
overleaf auth check
```

For self-hosted ShareLaTeX, set the server and cookie name:

```bash
overleaf auth check --base-url https://latex.example.com --cookie-name sharelatex.sid
```

Use `OVERLEAF_COOKIE` when the caller provides a complete Cookie header. Use `--session-file` only when the user explicitly wants file-based credential loading.

## Select a project

List projects first when no project ID is known:

```bash
overleaf project list --pretty
```

Pass either a 24-character project ID or an exact project name. Never guess with fuzzy matching. If duplicate exact names exist, use the ID.

## Work with files

Inspect the tree before accessing or changing a path:

```bash
overleaf file list PROJECT --pretty
overleaf file read PROJECT main.tex --raw
```

### Remote-first edit rule

For every existing Overleaf document, treat the current remote content as the
only valid edit base. Immediately before preparing an edit, pull the document
to a fresh temporary path and record the current history version. Apply only
the requested changes to that pulled snapshot. Here, "pull" means
`overleaf file read`; a Git checkout or an earlier project ZIP is not a current
remote snapshot.

Never pass a pre-existing local repository file directly to `file write`.
Local files may contain useful intended changes, but they are not authoritative:
diff them against the freshly pulled remote snapshot and transfer only the
intended hunks. Preserve all other remote content, including collaborator edits
that are absent locally.

Immediately before writing, pull the same remote document again. If it differs
from the edit base, do not write the prepared target. Rebuild the target from
the new remote snapshot, then repeat the pre-write comparison. This rule also
applies to batch syncs and files that appear unchanged locally.

Read [safe-edit-sop.md](references/safe-edit-sop.md) before mutating any existing
document. Its remote-first merge procedure is mandatory, not optional.

Write text through Overleaf OT so concurrent-version checks remain active:

```bash
overleaf file write PROJECT main.tex --from /tmp/main.remote-merged.tex
overleaf file write PROJECT sections/new.tex --content 'Text' --create
```

For an existing document, `file write` refuses diffs that touch any Review comment range. It creates a labeled history checkpoint before a real change, then verifies the final content and every existing thread's quoted text and resolved state. Keep the returned checkpoint version and rollback descriptor.

Use `upload` only for a new binary path. The CLI refuses an existing target because upload replacement can recreate the entity and detach review metadata. Use `--output` for downloads. Require `--yes` for deletion.

### Rename, delete, and clean up files

Owners and collaborators with edit rights ("Can edit") can rename, move, and
delete files; viewers and reviewers cannot. Every command below re-reads the
project tree afterwards and reports what Overleaf actually did.

```bash
overleaf file rename PROJECT figures/old.pdf new.pdf                 # bare name, same folder
overleaf file rename PROJECT figures/old.pdf figures/new.pdf         # same-folder path also works
overleaf file move PROJECT figures/new.pdf archive                   # change folders with move
overleaf file delete PROJECT figures/a.pdf figures/b.pdf --dry-run   # preview, no changes
overleaf file delete PROJECT figures/a.pdf figures/b.pdf --yes       # one checkpoint, then delete all
overleaf file prune PROJECT --root main.tex --root supp.tex          # dry run: list unreferenced files
overleaf file prune PROJECT --root main.tex --only 'figures/*' --yes # delete the unreferenced figures
```

- `file rename` refuses an existing target and a different folder. It does not
  rewrite `\includegraphics` or `\input` references; update those with
  `file write`. Its JSON carries an `undo` command. Pass
  `--checkpoint-comment` to label history first.
- `file delete` takes several paths, validates all of them before deleting
  anything, refuses the main document, and needs `--recursive` for a non-empty
  folder. It labels history first and returns a `restore` list of
  `history revert-file` commands, one per deleted file.
- `file prune` scans the roots for `\input`, `\include`, `\import`,
  `\includegraphics` (with or without extension, honouring `\graphicspath`),
  `\bibliography`, `\addbibresource`, `\usepackage`/`\documentclass` of project
  `.sty`/`.cls` files, `\bibliographystyle`, and listing inputs. Roots are the
  `--root` documents, the main document, and every other document containing
  `\documentclass` (use `--roots-only` to scan only `--root` plus the main
  document). Roots, the main document, and standalone documents are never
  deleted. Files referenced only in comments are kept unless
  `--prune-commented`. It is a dry run unless `--yes`, and deletion also needs
  at least one `--only GLOB` (`*` matches one path segment, `**` any depth).
  If a reference uses a macro (for example `\includegraphics{\dir/a}`), prune
  lists it under `unresolved` and refuses to delete until you review it and pass
  `--allow-unresolved`.
- Review the dry-run JSON (`candidates`, `keptByComment`, `unresolved`,
  `missing`) with the user before adding `--yes`, then compile to confirm.

## Work with comments

Pull attached Review comments with document paths, quoted text, state, and messages:

```bash
overleaf comment list PROJECT --pretty
overleaf comment list PROJECT --include-resolved --pretty
```

Prefer exact quoted text when adding a comment:

```bash
overleaf comment add PROJECT main.tex --quote 'exact text' --content 'Review note'
```

If the quote repeats, add `--occurrence N`. Use `--start` and `--end` only when exact UTF-16 offsets are already known.

```bash
overleaf comment reply PROJECT THREAD_ID --content 'Reply'
overleaf comment edit PROJECT THREAD_ID MESSAGE_ID --content 'Revised reply'
overleaf comment resolve PROJECT THREAD_ID
overleaf comment reopen PROJECT THREAD_ID
```

### Reply idempotently

Before replying to any existing thread, run `overleaf auth check --pretty` to
obtain the authenticated `userId`, then pull the latest threads with
`comment list --include-resolved`. Inspect every message in the target thread.

- If the authenticated user has already posted the intended reply verbatim,
  do nothing. Never append the same reply again.
- If the authenticated user has an earlier reply that should now say
  something different, edit that message by its message ID with
  `comment edit`; do not append a replacement reply.
- Use `comment reply` only when the authenticated user has no existing reply
  that serves the same purpose, or when the user explicitly requests a new
  conversational follow-up.
- If several personal replies already exist, edit the latest relevant one.
  Do not delete or consolidate messages without explicit authorization.

Re-read the thread after the mutation and verify the message ID, final content,
author user ID, and resolved state. These checks apply to batch comment replies
as well as single-thread operations.

When the required edit changes reviewer-quoted text, preserve the thread and move its range in the same OT update:

```bash
overleaf comment replace PROJECT THREAD_ID --content 'replacement text'
```

Do not use `file write` or delete/re-add the comment for this case. `comment replace` checkpoints the project and verifies the original message IDs, contents, resolved state, thread ID, and new quoted text.

Require `--yes` for deleting messages or threads. Read comments again after a mutation when the user needs confirmation.

## Compile and inspect history

Without `--root`, compiles use the project's main document. Check or change it with:

```bash
overleaf settings get PROJECT --pretty          # compiler, rootDocPath, imageName, spellCheckLanguage
overleaf settings set-root PROJECT main.tex     # sets the main document and verifies it by reading it back
```

`--root` overrides the main document for a single compile only.

```bash
overleaf compile run PROJECT --root main.tex
overleaf compile download PROJECT --output paper.pdf
overleaf compile log PROJECT --output output.log
overleaf compile run PROJECT --pdf-output paper.pdf --log-output output.log
overleaf history list PROJECT
overleaf history labels PROJECT
overleaf history checkpoint PROJECT --comment 'Before revision batch'
overleaf project download PROJECT --output project.zip
```

Treat a compile request as successful only when `.compile.status` is `success`. Return the structured compiler error otherwise.

Use `compile download` or `compile log` to compile once and save one artifact. Use `compile run` with both output options to save the PDF and log from the same build. Do not manually construct compile CDN URLs.

Use explicit historical rollback only after inspecting the checkpoint version:

```bash
overleaf history revert-file PROJECT main.tex --version VERSION --yes
overleaf history revert-project PROJECT --version VERSION --yes
```

Each revert first creates an undo checkpoint. Never auto-run a rollback after a verification failure because it can overwrite edits made concurrently. Read [safe-edit-sop.md](references/safe-edit-sop.md) before modifying reviewed content or performing a multi-file revision.

## Mutation rules

- Read the project tree or comments before changing an existing entity.
- Pull each existing remote document immediately before editing and use that
  snapshot as the merge base; never overwrite it with a stale local copy.
- Re-pull immediately before `file write`; if the remote changed, rebase the
  intended hunks onto the new remote content before writing.
- Route unannotated edits through `file write`; route edits to reviewer-quoted text through `comment replace`.
- Make comment replies idempotent: inspect the authenticated user's existing
  messages first, edit an applicable personal reply, and append only when no
  applicable personal reply exists.
- Compile, re-read comments, and inspect the resulting PDF before resolving a reviewer thread.
- Preserve exact project paths and IDs from CLI output.
- Use `--yes` only after the user has authorized the destructive operation.
- Use `overleaf api` only for an endpoint missing from the typed commands. Read [api.md](references/api.md) first and require `--yes` for raw mutations.
- Do not save or echo session cookies. Recommend rotating a cookie if it was pasted into a shared or persistent channel.

## Command reference

Run `overleaf --help` for the concise command index. Read [api.md](references/api.md) when implementing or diagnosing protocol behavior.
