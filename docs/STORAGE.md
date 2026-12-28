# Storage

How `@compeso/node-red-contrib-msg-queue` keeps messages on disk. You do not
need this to use the nodes; it helps with backups, moves and repairs. The byte
layout of the files is described at the top of
[lib/journal.js](../lib/journal.js).

## Directory of a queue

Each queue has its own directory under `msg-queue` in the Node-RED user
directory, or under the directory set with `msgQueueDir`:

```text
<user directory>/msg-queue/~<hash of node ID>/
```

The hash is the SHA-256 of the node ID in UTF-16LE encoding, written as 64
hexadecimal digits. The editor shows the ID of a selected node in the Info
sidebar. This command prints the directory name of the queue with the ID
`a1b2c3d4e5f60718`:

```bash
node -p "'~' + require('crypto').createHash('sha256').update(process.argv[1], 'utf16le').digest('hex')" a1b2c3d4e5f60718
```

```text
~2cf78e1f4353095ce5614de93eda5f1d85f7acb83858e5ca094339f2dcd94b6a
```

A queue inside a subflow has the ID that Node-RED gives it at runtime: the ID
of the subflow instance, a hyphen and the ID of the queue node in the subflow.
For nested subflows the IDs of the outer instances come first.

For the way back, from a directory to its queue, read `queue.json` in the
directory. The log also names the directory of each queue when Node-RED starts.

## Access rights

A queue creates its directories with mode 700 and its files with mode 600: only
the account that runs Node-RED can read them. On Windows the access rights of
the parent directory apply.

The modes of directories and files that already exist are not changed. This
also applies to queues that version 0.1.1 or an earlier version created with
the default modes of the system. The README shows how to restrict them.

If you give another account access to a queue directory, for example for a
backup, files that the queue creates later are private again. Run such a backup
as the Node-RED account or as an administrator.

## Files

| File                       | Content                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `000000000001.mqj` …       | the messages and the state of the queue                                             |
| `queue.json`               | node ID and name of the queue and the ID of its flow, to identify the directory     |
| `reserve-1`, `reserve-2`   | 32 KiB each, used when the disk is full                                             |
| `lock`                     | exists while the queue is open, see [One process per queue](#one-process-per-queue) |
| `undecodable-<number>.bin` | raw data of a message that could not be restored                                    |

Only the `.mqj` files are needed to restore a queue. The queue creates the
others itself.

- The data is written to numbered files (segments). The queue starts a new
  segment at around 8 MiB. A single larger message is stored whole in one
  segment. Segments whose messages have all been released are deleted. An empty
  queue starts a fresh segment once the active one has reached 1 MiB.
- Memory use does not grow with the number of stored messages. When Node-RED
  starts, the files of a queue are read once, so a very large backlog makes the
  start take longer. A deploy does not read them again, unless they have changed
  in the meantime.
- Messages are stored in the serialisation format of Node.js (V8), which newer
  Node.js versions can read. Empty the queues before you switch to an older
  major version of Node.js.

## When data reaches the disk

- A message is handed to the operating system before the node finishes handling
  it, and the note that a message has been released is written before the
  message is sent. That is why a crash of Node-RED neither loses a stored
  message nor repeats a released one.
- The operating system is asked to flush the data to the disk about a tenth of a
  second after a change, for everything that happened in that time together.
  After a power failure, changes that were not flushed yet can be missing: a
  message stored just before, or the note that a message was released, in which
  case this message is sent again after the restart. Disks that acknowledge a
  flush without performing it widen this window.
- On Windows, Node.js can flush the files but cannot separately flush their
  directory entries. A power failure can therefore make a newly created queue
  directory or segment unavailable even after a file flush. The same applies to
  file systems that do not support it, for example some network drives and
  shared folders of virtual machines. There the queue logs a warning when it
  starts. Other errors, such as a failing disk, still count as errors.

## When something goes wrong

- **A message cannot be written**, for example because the disk is full: the
  node reports an error, and a `catch` node receives it together with the
  message.
- **The disk is full**: a release and a reset have to be recorded, too. When
  there is no space left for that, the queue logs a warning and writes the
  records into the files of its reserve, which occupy their space already. The
  two files take turns, so that any number of messages can be released, even if
  another program takes all space that becomes free. New messages are rejected
  until the reserve is complete again and there is space for the message, too.
  Some file systems need new space even to overwrite or rename a file: Btrfs,
  ZFS, and APFS on macOS once nothing at all is free. There the next point can
  apply.
- **A release or a reset cannot be recorded**: it does not take place, and the
  messages stay stored. Once the storage works again, a new release count starts
  the release. A successfully stored message also resumes it if a release count
  is still pending.
- **Power failure during a write**: every record has a checksum. A record that
  was only partly written is discarded on the next start, with a warning.
- **Damaged file**: the node logs an error, skips the unreadable messages and
  keeps the rest. A message cannot use this to smuggle something in: bytes in a
  message that look like the beginning of a stored record are masked before
  they are written. Messages stored by version 0.2.0 and earlier do not have
  this protection.
- **A message that Node.js cannot restore** is skipped with an error, and its
  raw data is saved as `undecodable-<number>.bin` in the queue directory. The
  file is not deleted automatically.

## One process per queue

Two processes that write to the same queue would destroy its data. A queue
therefore locks its directory while it is open. This matters when Node-RED is
started a second time with the same user directory but another port, or with a
copy of the flows and the same `msgQueueDir`.

A queue that is in use stays closed in the second process. The node shows
`storage unavailable`, rejects messages with an error that names the other
process, and tries again every five seconds.

A crash or a power failure does not leave a queue locked. On macOS and Windows
the operating system holds the lock and ends it with the process. On Linux the
file `lock` names the process and the time of its start, and only counts while
exactly this process is running. You never have to delete it.

The lock does not work between different machines, nor between containers on
Linux, nor on file systems without locks. There a queue opens without
protection.

## Backup and move

Stop Node-RED and copy the queue directory, with or without the files that are
not needed to restore a queue. To move all queues, copy the directory
`msg-queue` to its new place and set `msgQueueDir`. The queues find their
messages again as long as the node IDs stay the same.

## Going back to an earlier version

The files name the version of their format, and an earlier release of this
package refuses a version it does not know: the node shows
`storage unavailable`, and the files stay as they are. Once a newer release is
installed again, the queue continues.

| Format | Written by                                                              |
| ------ | ----------------------------------------------------------------------- |
| 2      | version 0.1.0 and later                                                 |
| 3      | version 0.3.0 and later, only for a file that contains a masked message |

A masked message is rare, so going back usually just works. To be sure, let the
queue release all messages first: an empty queue returns to format 2 when
Node-RED stops normally or restarts to load the earlier version.

## Queues from builds before 0.1.0

This section only concerns builds from the repository before the first npm
release. Version 0.1.0 and later read their journal format 1 but do not write
it. To return to such a build, restore a backup.

These builds derived the directory name directly from the node ID. An existing
directory is reused when its name identifies the node unambiguously. Some names
could represent several IDs, for example `line A` and `line_A`; letter case can
be ambiguous on a case-insensitive file system. In that case the node reports
the old path and the new path for its own ID, and stops before opening the
journal.

1. Stop Node-RED and back up the old directory.
2. Establish which queue owns its contents, using your flow history or backups.
3. Move the whole directory to the new path which that node reported.

If the destination already exists, preserve both directories and resolve their
contents separately. If messages from separate queues were already mixed,
recover the individual queues from backups where possible.
