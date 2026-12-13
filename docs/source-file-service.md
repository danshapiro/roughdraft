# Original-file source service

Roughdraft can use originals that are visible on another side of a container
boundary without mounting those originals into the editor container. A small
foreground service runs where the original paths are visible. The editor uses a
private Unix socket to inspect and publish those files at their current paths.
This handles applications that save by replacing a file with a new inode.

The service is general: grants can select arbitrary files or directories. The
application contains no special case for an instruction file, account, or path.
Deployment repositories own service supervision, socket ownership, configured
grants, path mappings, and rollout.

## Source-host configuration

Run the installed CLI on the host that can see the originals:

```sh
roughdraft source-service --config /absolute/source-config.json
```

The command stays in the foreground until SIGINT or SIGTERM, then closes its
connections and removes its socket. An example configuration is:

```json
{
  "sourceId": "workspace-files",
  "stateDirectory": "/private/roughdraft-source/state",
  "socketPath": "/private/roughdraft-source/runtime/files.sock",
  "grants": [
    { "path": "/originals/project", "kind": "directory" },
    { "path": "/originals/separate-note.md", "kind": "file" },
    { "path": "/originals/reference", "kind": "directory", "writable": false }
  ]
}
```

1. Keep `sourceId`, state storage, and socket path stable across restarts. State
   pins the canonical grant locations and retains save outcomes. Each restart
   gets a new connection epoch so clients must refresh before saving.
2. Run as the owner allowed to read and replace the selected originals. A
   writable original also needs a writable parent directory for atomic
   publication. An exact-file grant does not authorize neighboring files.
3. Share the **socket directory**, rather than the socket inode, with a container.
   A replacement socket must become visible after a service restart. Socket and
   state permissions are private to the service owner; use a matching container
   UID or an installation-owned equivalent. The protocol does not listen on TCP.
4. Missing originals remain missing. The service does not recreate a deleted
   original unless the caller explicitly requests creation with an absent-file
   precondition. Changing a symlink to a different canonical target pauses
   access rather than silently changing the authorized original.

The optional limits are `maxRequestBytes` (default 16 MiB), `requestTimeoutMs`
(default 10 seconds), `maxOperations` (default 10,000), and
`acknowledgedRetentionMs` (default 24 hours). Choose limits together with the
client message and cache limits; base64 binary responses are larger than the
original bytes. The service emits structured events and does not log file
contents.

## Editor-side configuration

Point `ROUGHDRAFT_FILE_SOURCES` at a JSON file when starting the installed editor.
The file contains a `sources` array:

```json
{
  "sources": [
    {
      "sourceId": "workspace-files",
      "socketPath": "/source-runtime/files.sock",
      "mappings": [
        {
          "localPath": "/connected/project",
          "sourcePath": "/originals/project",
          "kind": "directory"
        },
        {
          "localPath": "/connected/separate-note.md",
          "sourcePath": "/originals/separate-note.md",
          "kind": "file"
        }
      ]
    }
  ]
}
```

`localPath` is the name used by the editor and CLI. It need not exist inside the
container. `sourcePath` is the path used by the source service. A hosted wrapper
can pass the same `sources` array as `createApp({sourceFiles: sources})`.

The container needs its private review-state directory and the source runtime
socket directory. It does not need an original-file or original-directory bind
mount. Existing authorization in the hosting wrapper still applies; source
routing does not authorize a caller that the wrapper rejects.

The client refreshes source observations before API operations and polls active
reviews with bounded concurrency and cache size. A mapped source never falls
back to a stale file visible locally. Relative binary images use the same source
route. When the source is disconnected, saving to that file pauses while the
review draft and recoverable feedback remain separate from the original.

## Publication and interrupted saves

A publication supplies a unique operation identity, the inspected source
version, intended text, and an expiry. Versions include the source identity,
canonical path, inode, contents, mode, and modification time. The service checks
the precondition again immediately before publication and preserves the existing
mode. New-file creation is exclusive.

The service records an operation before preparing bytes. A same-directory
staging file and hardlink witness identify a prepared inode. A committed result
has an immutable `publishedVersion`; its fresh snapshot can already contain a
newer edit by another writer. Equal text by itself never proves that an
interrupted operation published.

1. `status` only reports an outcome; it does not replay or resolve a write.
2. `resolve` can reject an operation that never prepared, fence an unknown
   operation against late arrival, or confirm a publication using the recorded
   inode witness. An uncertain result stays uncertain if it lacks that proof.
3. `ack` releases known staging/witness files only after the review has preserved
   the outcome. Replaced witnesses are preserved and return a diagnosable error.
4. Acknowledged outcomes can expire after both their publication deadline and
   retention period. Unresolved outcomes are retained; storage pressure refuses
   new operations rather than deleting evidence needed for recovery.

The editor must persist its review-side intent, release its synchronous review
lock, await source publication, then reacquire the lock and finish that same
operation. It must resolve an uncertain result before sending a replacement
operation. Never await a socket request while holding a synchronous review lock.

## Maintained container verification

Build the server and RFM packages, then use an **existing** installed image:

```sh
pnpm --filter @roughdraft/server build
node scripts/verify-source-files.mjs --image EXISTING_IMAGE --compiled --label candidate
```

Without `--compiled`, the container tests the selected image's own server/RFM
output. The host source command always runs from this checkout's built CLI.
The verifier does not build images or touch production services.

It creates disposable originals under `.test-tmp/`, a short private socket
directory under `~/.cache/roughdraft-source-proof/`, and one labeled private
container. It exercises directory and exact-file mappings, a binary relative
image, outside atomic replacement, stale-save rejection, guarded publication,
deletion/recreation, preserved draft and unfinished feedback during an outage,
and reconnection to a new service epoch. It asserts that no originals are
mounted or visible in the container.

The run has an overall deadline and per-command timeouts. Failure and SIGINT or
SIGTERM stop the owned source process and container and remove only the run's
fixtures/socket directory. Compact receipts and structured source/server logs
are kept in `test-results/source-file-service/`. SIGKILL cannot run in-process
cleanup; a retained running receipt records the owned paths and container for
later cleanup.

This verifies local Linux container/Unix-socket behavior. It does not establish
network transport or Windows named-pipe support. It also does not make writes
from outside applications transactional: a writer that ignores coordination can
still replace a file in the final filesystem race after a precondition check.
The review must continue observing the current original and preserve newer
incoming changes.
