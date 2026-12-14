# Offline session audit

`dsh-time-audit` verifies **one trusted, stationary snapshot**. It is a local terminal command, not a Web endpoint. It does not boot a profile, contact a model, register a workspace, start a goal, repair a log or write back to the source. It never deletes the backups it creates.

## Before running

- Use Linux, Node 24 with built-in Zstandard support and a trusted, already installed `@deepseek-ai/dsh` **0.2.2-rc.1**. Set `DSH_ROOT` to that package directory, or leave it unset for offline `npm root -g` discovery. Run as the owner, not as an elevated account.
- Obtain the lowercase SHA-256 digest from an **independent trusted record**. The digest establishes byte equality, not provenance. Use an offline copy from a known source, not a live writer's log. Do not grant the command access to arbitrary uploads.
- Supply the original session ID and the absolute workspace path stored in its header. The command treats the workspace path as metadata; it does not open the workspace. IDs begin with an ASCII letter or digit and contain up to 128 letters, digits, underscores or hyphens.
- Supply an absolute, normalized path to a nonempty v4 JSONL/Zstd file ending in `.zstd` or `.zstd.bak…`. It must be a regular file owned by the caller, with a single hard link and no group or other access. Use mode `0600` or `0400`. Symlinks are refused, including in parent directories.
- Prepare a separate, existing, caller-owned **0700** directory for `--backup` on a trusted local filesystem. No symlinks or concurrent changes. Keep it outside every live storage tree, workspace, source directory and watched location. Do not use a repository or a general temporary directory as the backup base. Allow room for two copies plus runtime overhead.
- The command rejects overlap with the input directory, a native source hierarchy it can identify, the standard sessions directories and `DSH_TIME_SESSIONS_ROOT` if supplied. For a custom production layout, set `DSH_TIME_SESSIONS_ROOT` to the absolute session root before running. The command cannot discover every custom root, mount alias, active writer or other account's configuration. Isolation is also an operator responsibility.

## Run

Set the five shell variables to the verified input values first. The command has no implicit source, automatic selection or network fallback.

```sh
dsh-time-audit --source "${SOURCE:?}" --id "${SESSION_ID:?}" \
  --cwd "${SESSION_CWD:?}" --sha256 "${EXPECTED_SHA256:?}" \
  --backup "${BACKUP_BASE:?}"
```

From a source checkout, replace `dsh-time-audit` with `node bin/audit.mjs`. Standard output is one JSON line. Exit 0 requires `ok: true` and `stage: "verified"`. A nonzero exit is **not verified**. A missing report, including an interrupted command, is never success. The report omits paths, conversation text, objectives and raw error messages. It still contains an ID and a fingerprint: handle it as local metadata.

Example fields (illustrative, not a real digest):

```json
{"schema":"tm-audit-1","id":"fixture","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","ok":true,"stage":"verified","backup":"audit-Ab12Cd","frames":2,"events":12,"turns":2,"messages":4,"inherited":0,"goal":null,"backupVerified":true}
```

`sha256` is the supplied reference, **not** a claim that a failed input matched it. Invalid arguments can yield null identity fields. `backup` is only the generated subdirectory name, never an absolute path. The preserved byte copy is under that subdirectory as `session.v4.jsonl.zstd`. A separate `readback` tree holds the native reader's copy. Both contain the entire history and need the same protection. Existing snapshots are never overwritten. Names alone do not prove integrity: `backupVerified: true` indicates the independent copy was read back and matched the reference; this can be true even if the history is corrupt. Retain failed cases for investigation and apply a separate local retention policy.

## What the stages mean

| Stage | Interpretation on failure |
| --- | --- |
| `arguments`, `isolation`, `source` | Check the five arguments, ownership, permissions, file type, size and separation. No repair is attempted. |
| `digest` | The bytes differ from the reference. Do not substitute a digest computed from the suspect input. |
| `backup`, `backup-stability`, `source-stability`, `stability` | A copy failed or an identity, size, timestamp or digest changed. Preserve any created files; investigate before retrying. |
| `frames` | A frame, checksum, UTF-8 sequence, header identity, final newline or resource bound failed. The first frame must contain only the v4 session header and its newline. |
| `runtime` | Check the installed Node and DSH versions, the package root and required native modules. No packages are downloaded. |
| `list`, `stat`, `open`, `read` | A fresh JSONL backend could not discover exactly one matching artifact, open a read-only handle or reproduce the complete physical row count and inherited boundary. |
| `replay`, `goal`, `tail` | Session restoration, message derivation, strict goal fold, goal projection or closed turn/step checks failed. The command never appends synthetic closers. |

Limits per run: 64 MiB compressed, 256 MiB decompressed, 128 MiB decoder window and 100,000 checksummed frames. Exceeding a limit is not evidence of corruption. `turns` counts balanced turn endings, not just successful answers. `goal` is the stored phase (`active`, `paused`, `blocked`, `complete`) or null, never process-local activation. `inherited` counts inherited events, excluding the child marker.

A pass does not prove that no whole frame was lost before the reference was made, that attachments are available, that a workspace contains this session, or that the Web client will display it. Do not replace a live log with a backup based on this report.

## Tests

`node --test tests/audit.test.mjs` uses disposable synthetic data only. The real storage integration explicitly skips if the supported local DSH installation is absent. The command itself never treats a missing runtime as success.
