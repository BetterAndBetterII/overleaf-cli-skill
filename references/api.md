# Overleaf CLI protocol reference

## Contents

- Authentication and output
- Typed command coverage
- Rename, delete, and prune
- Review comment model
- OT document updates
- Compile artifacts
- History checkpoints and restore
- Raw API escape hatch
- Compatibility limits

## Authentication and output

The CLI authenticates with `OVERLEAF_SESSION2`, `OVERLEAF_COOKIE`, or `--session-file`. It loads `/project`, parses `ol-user_id` and `ol-csrfToken`, maintains cookies returned by the server, and adds CSRF data to mutations.

Commands emit one JSON value. `file read --raw` and downloads without `--output` emit raw bytes.

Exit code `2` means authentication failed. Other command or protocol failures use exit code `1` and emit a JSON error on stderr.

## Typed command coverage

| Area | Actions |
|---|---|
| `auth` | `check` |
| `project` | `list`, `get`, `create`, `clone`, `rename`, `archive`, `unarchive`, `trash`, `restore`, `delete`, `download` |
| `file` | `list`, `read`, `download`, `write`, `upload`, `mkdir`, `rename`, `move`, `delete`, `prune` |
| `comment` | `list`, `threads`, `add`, `replace`, `reply`, `edit`, `resolve`, `reopen`, `delete-message`, `delete-thread` |
| `compile` | `run`, `download`, `log`, `stop`, `clean` |
| `history` | `current`, `checkpoint`, `list`, `labels`, `label-create`, `label-delete`, `download`, `revert-file`, `revert-project` |
| `chat` | `list`, `send` |
| `settings` | `get`, `set-root`, `set` |
| `tag` | `list`, `create`, `rename`, `delete`, `add-project`, `remove-project` |

Project selectors use IDs or exact names. File selectors use exact project-relative paths.

## Rename, delete, and prune

The editor routes are `POST /project/:projectId/:entityType/:entityId/rename` with `{name}`, `POST .../move` with `{folder_id}`, and `DELETE /project/:projectId/(doc|file|folder)/:entityId`. Overleaf guards all of them with `ensureUserCanWriteProjectContent`, the same check as editing a document: owners and "Can edit" collaborators pass, viewers and reviewers do not. Creating a history label needs write or review access.

The rename route takes a bare name and answers HTTP 400 `invalid element name` for a path and `file already exists` for a taken name. `file rename` accepts a bare name or a same-folder path, rejects a taken target or another folder before posting, and re-reads the tree to confirm the entity ID now sits at the new path. Rename keeps the entity ID, so the main-document setting and attached comments survive.

`file delete` resolves every path first and deletes nothing if one is missing. It refuses the main document (or a folder holding it) and requires `--recursive` for non-empty folders. It creates one history label, deletes sequentially, reports partial progress if a request fails, and re-reads the tree to confirm that the deleted IDs are gone. `history revert-file PATH --version LABEL_VERSION` restores a deleted file at its old path, with a new entity ID.

`file prune` joins the project over Socket.IO, reads the root documents, and follows `\input`/`\include`/`\import`/`\subfile` plus project `.sty`/`.cls` files. It strips `%` comments (keeping `\%`), resolves graphics against `\graphicspath` and the pdfTeX extension list, and marks every matching candidate as referenced. Arguments containing `\` or `#` are reported as `unresolved`. Deletion goes through the same path as `file delete`. Before deleting, it checks that each candidate path still has the entity ID it had when the plan was made.

## Review comment model

`GET /project/:projectId/threads` contains messages and resolved state. `GET /project/:projectId/ranges` attaches each thread ID to a document and text range. The CLI joins both responses with the Socket.IO project tree so `comment list` includes a document path.

Adding a comment has two required writes:

1. Create the thread message at `/project/:projectId/thread/:threadId/messages`.
2. Attach `{p, c, t}` to the document through an OT update.

Resolve, reopen, and delete-thread routes need both document ID and thread ID. The CLI derives the document ID from ranges unless `--doc-id` is provided.

`comment replace` submits deletion, insertion, and `{p, c, t}` attachment in one OT update using the original thread ID. Overleaf's range tracker moves the existing range for that thread. The CLI rejects overlap with a second thread and verifies that the thread messages and resolved state did not change.

## OT document updates

Overleaf uses Socket.IO 0.9. The CLI performs the HTTP handshake, opens an authenticated WebSocket, waits for `joinProjectResponse`, joins the document, computes text operations, and submits them with the current document version.

The OT `hash` uses Git blob framing but the length field is the JavaScript
string length (UTF-16 code units), matching Overleaf's browser client. It is not
the UTF-8 byte length; using bytes makes otherwise valid updates fail with
`Invalid hash` whenever the resulting document contains non-ASCII text.

Creating a history checkpoint flushes the project and can invalidate an open
Socket.IO session. Checkpointed OT commands therefore reconnect, rejoin the
document, and refuse the update if its content or attached comment ranges
changed while the checkpoint was created.

Direct text writes and comment attachment currently require `sharejs-text-ot`. If Overleaf returns another OT type, the CLI stops instead of replacing a document through delete/upload.

Positions are JavaScript UTF-16 code-unit offsets. Prefer `comment add --quote` because byte offsets from shell tools are wrong for some Unicode text.

`file write` parses comment ranges as boundary inputs before applying the text diff. A deletion intersecting the half-open range or an insertion strictly inside it is rejected; insertion at the start shifts the range and insertion at the end remains outside under legacy range-tracker semantics. Non-overlapping OT operations should shift ranges without changing their quoted text; the CLI rejoins the document and verifies that property. Diff cleanup that can absorb unchanged equalities is intentionally disabled for this preflight.

## Compile artifacts

Use one build for PDF and log output:

```bash
overleaf compile run PROJECT --pdf-output paper.pdf --log-output output.log
```

Use the shorthand commands when only one artifact is needed:

```bash
overleaf compile download PROJECT --output paper.pdf
overleaf compile log PROJECT --output output.log
```

Each command triggers a compile. For current Overleaf CDN responses, the CLI combines `pdfDownloadDomain` with the exact artifact URL and supplies `compileGroup`, `clsiserverid`, and `enable_pdf_caching=true`. It deliberately omits frontend session cookies on the cross-origin CDN request. When both `pdfDownloadDomain` and `clsiServerId` are absent, the response is parsed as the legacy/self-hosted protocol and the relative artifact route is downloaded through the authenticated web client. A response containing only one CDN field is rejected as malformed rather than retried through another route.

## History checkpoints and restore

The typed commands use these browser endpoints:

| Operation | Endpoint | Body/result used by CLI |
|---|---|---|
| Flush current edits | `POST /project/:id/flush` | `{}` |
| Read current version | `GET /project/:id/updates?min_count=1` | `updates[0].toV` |
| Label checkpoint | `POST /project/:id/labels` | `{comment, version}` |
| Restore one path | `POST /project/:id/revert_file` | `{version, pathname}` |
| Restore project | `POST /project/:id/revert-project` | `{version}` |
| Download snapshot | `GET /project/:id/version/:version/zip` | ZIP bytes |

Checkpoint creation flushes first, parses the latest `toV`, then labels that exact version. Safe content writes return a file or project rollback descriptor. Restore commands require `--yes`, create an undo checkpoint, flush and compare the head again before restore, then flush and report the new head version afterward.

Official file restore reconstructs the entity from the historical snapshot. It can change the entity ID; when historical comment thread IDs collide with current IDs, Overleaf can copy a thread under a new ID. For this reason restore preserves recoverable content and review state, not stable database identities.

The head comparison narrows but does not remove the race: Overleaf exposes no server-side compare-and-swap across `flush` and revert. Project restore appends restore changes at the current head and can be partially applied because files are restored sequentially. Always refresh the tree, source, and comments after a restore; never reuse cached entity or thread IDs.

## Raw API escape hatch

Use a relative route only:

```bash
overleaf api GET project/PROJECT_ID/metadata
overleaf api POST project/PROJECT_ID/custom-route --body '{"key":"value"}' --yes
```

The raw command uses the same cookie, CSRF, retry, and error handling. It rejects absolute URLs. All mutating methods require `--yes`.

## Compatibility limits

- Overleaf does not publish these browser-internal APIs as a stable public contract.
- The implementation was verified against `www.overleaf.com` and the `overleaf_session2` cookie in July 2026.
- Self-hosted instances may use `sharelatex.sid`, a different base URL, or older endpoints.
- The CLI references the Overleaf Workshop protocol design but uses an independent implementation. Its direct dependencies are MIT-licensed.
