# Safe reviewed-document editing SOP

## Purpose

Preserve Overleaf Review threads while changing LaTeX, leave a labeled recovery point, verify the compiled result, and make rollback explicit.

## Remote-first merge invariant

The live Overleaf document is authoritative. A local checkout, downloaded ZIP,
or previously pulled file may be stale and must never be pushed wholesale over
an existing document.

For every edited document:

1. Pull the latest remote content to a fresh temporary file.
2. Build the target from that pulled file, applying only the requested hunks.
3. Pull the remote document again immediately before writing.
4. If the second pull differs from the first, discard the prepared target as a
   write candidate and reapply the intended hunks to the second pull.
5. Write only after the two consecutive remote snapshots match.

When a local file contains desired changes, use it only as a diff source. Review
every hunk against the pulled remote base; omit unrelated local differences and
preserve remote-only collaborator edits. A batch sync does not relax this rule.

## 1. Capture the baseline

Use exact IDs and paths. Include resolved threads because their ranges must also survive an edit.

```bash
overleaf file list PROJECT --pretty
overleaf comment list PROJECT --include-resolved --pretty
overleaf file read PROJECT path/to/file.tex --output /tmp/file.remote-base.tex
overleaf history current PROJECT --pretty
```

For a coordinated multi-file revision, add one batch-level checkpoint. Individual safe writes will also add file-level checkpoints.

```bash
overleaf history checkpoint PROJECT --comment 'Before reviewer revision batch' --pretty
```

Record the returned version. Do not infer a version from timestamps.

## 2. Classify each edit

| Edit | Command | Reason |
|---|---|---|
| Does not touch reviewer-quoted text | `file write` | OT shifts unaffected ranges; the CLI checks overlap and verifies all attached threads. |
| Replaces the exact text carrying one thread | `comment replace` | Replaces text and reattaches the original thread ID in one versioned OT update. |
| Touches overlapping comment ranges | Stop and split or obtain a reviewer decision | Moving one thread could change another thread's intended quote. |
| Adds a new binary | `file upload` to a new path | Existing-path upload is rejected. |
| Replaces an existing document or binary by upload | Do not use | Delete/recreate semantics can change entity IDs and review metadata. |
| Renames a figure or other file | `file rename`, then `file write` the documents that reference it | Rename keeps the entity ID; the CLI does not rewrite references. |
| Removes files no document uses | `file prune` dry run, review, then `--only GLOB --yes` | Labels history first; never deletes roots, the main document, or standalone documents. |

Prepare the complete target by copying the freshly pulled remote base and
applying only the intended changes. Do not start from an existing repository
copy.

Before writing, pull again and compare with the base:

```bash
overleaf file read PROJECT path/to/file.tex --output /tmp/file.remote-prewrite.tex
cmp /tmp/file.remote-base.tex /tmp/file.remote-prewrite.tex
```

If `cmp` reports any difference, do not write. Rebuild the target from
`/tmp/file.remote-prewrite.tex`, promote that file to the new remote base, and
repeat the pull-and-compare step.

Only after the comparison succeeds, write the merged target:

```bash
overleaf file write PROJECT path/to/file.tex --from /tmp/file.after.tex \
  --checkpoint-comment 'Before revising path/to/file.tex'
```

If the CLI reports a comment-range conflict, use the exact returned thread ID:

```bash
overleaf comment replace PROJECT THREAD_ID --content 'replacement text' \
  --checkpoint-comment 'Before addressing reviewer thread THREAD_ID'
```

Do not bypass the conflict by deleting the thread, uploading over the file, or editing by raw API.

## 3. Verify before resolving comments

### Reply without duplication

Treat a thread reply as an idempotent update.

1. Run `overleaf auth check --pretty` and record the authenticated `userId`.
2. Pull `overleaf comment list PROJECT --include-resolved` immediately before
   responding.
3. Find messages in the target thread whose `user_id` matches that `userId`.
4. If the intended text already exists, make no mutation.
5. If an applicable personal reply exists but needs revision, run:

```bash
overleaf comment edit PROJECT THREAD_ID MESSAGE_ID --content 'Revised reply'
```

6. Run `comment reply` only when there is no applicable personal reply, unless
   the user explicitly asks for a separate follow-up message.
7. Pull the thread again and verify the retained message ID, author, content,
   and resolved state.

Never append an identical response merely because the underlying source was
edited again. Never delete duplicate historical messages without explicit
authorization.

Check the CLI result for `changed`, `checkpoint.version`, verification counts, and the rollback descriptor. Then verify source, comments, and compilation independently.

```bash
overleaf file read PROJECT path/to/file.tex --output /tmp/file.verified.tex
overleaf comment list PROJECT --include-resolved --pretty
overleaf compile run PROJECT --pretty
```

Use the project's configured root by default. Pass `--root` only after confirming the exact root path with `overleaf settings get PROJECT` (`rootDocPath`).

Acceptance criteria:

1. The intended target was derived from a fresh remote snapshot, not a stale
   local file.
2. The verified remote source equals the intended target.
3. Every pre-existing thread is present on the intended quoted text with its messages and state intact.
4. Compile output has `.compile.status == "success"`.
5. The PDF visually reflects the intended wording/layout and has no new broken references or rendering artifacts.
6. Reply to or resolve a thread only when the user has authorized that reviewer-facing action.

## 4. Roll back

Prefer file rollback when only one path is wrong:

```bash
overleaf history revert-file PROJECT path/to/file.tex --version CHECKPOINT_VERSION --yes
```

Use project rollback only when the entire revision batch must be undone:

```bash
overleaf history revert-project PROJECT --version CHECKPOINT_VERSION --yes
```

Both commands create an undo checkpoint immediately before restoring. After rollback, repeat source, comment, compile, and PDF verification.

The CLI aborts if history advances between creating the undo checkpoint and its second head check, and reports the new head after restore. This is not a server-side lock; a collaborator can still edit in the remaining interval.

Do not auto-rollback on a write verification error. Another collaborator may have changed the project after the checkpoint, so automatic restore could erase their work.

## Restore limits

- Overleaf file restore deletes and recreates the entity; document/entity IDs may change.
- Historical comment ranges and state are restored, but a thread ID that still exists in the current project may be copied to a new ID to avoid collision.
- Project restore can overwrite every change made after the selected version, including concurrent collaborator edits.
- Project restore applies files sequentially rather than as one transaction; an API failure can leave a partial restore that requires a full tree/source/comment audit.
- History restore is not a transactional rollback for REST comment-message CRUD. Treat comment reply/edit/resolve/delete as separate reviewer-facing mutations and verify them directly.
