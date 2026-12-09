# node-red-contrib-msg-queue

A persistent message queue for Node-RED that releases a counted number of
messages on demand.

The `msg queue` node stores every incoming message on disk. A second node,
`msg queue control`, tells the queue how many messages to send on. Stored
messages and the remaining count survive a deploy, a restart of Node-RED, a
reboot and a crash of the Node-RED process.

```text
            ┌───────────┐
messages ──▶│ msg queue │──▶ released messages
            └───────────┘
                  ▲
   number ──▶ msg queue control        (as many control nodes as you like)
```

## Package

- npm package: `@compeso/node-red-contrib-msg-queue`
- Node-RED types: `msg-queue`, `msg-queue control`
- Palette labels: `msg queue`, `msg queue control` (category *function*)

The package has no dependencies.

## Requirements

- Node.js `>=22.0.0`
- Node-RED `>=4.0.0`

## Installation

Use *Manage palette* in the Node-RED editor, or install the package into your
Node-RED user directory:

```bash
npm install @compeso/node-red-contrib-msg-queue
```

Restart Node-RED after an installation from the command line.

## How it works

### msg queue

Takes any message and stores it. The node has one output, on which the
messages leave in the order in which they arrived, with all their properties
and their original `_msgid`.

The node keeps a *release count*: the number of messages it may still send. A
new queue starts with 0, so it only stores until a control node sets a count.

### msg queue control

Has one input and no output. In its settings you select the queue it
controls; the queue can be on any flow tab.

| Message               | Effect                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `msg.payload` = `5`   | The queue releases 5 messages. The number replaces what was left of an earlier number.   |
| `msg.payload` = `0`   | The queue stops releasing at once.                                                       |
| `msg.reset` (any value) | The queue discards all stored messages and stops releasing. `msg.payload` is ignored.  |

The count must be a whole number between 0 and `Number.MAX_SAFE_INTEGER`
(9,007,199,254,740,991). A string of digits such as `"5"` or `"005"` is
accepted in the same range. Whitespace, including a trailing newline, makes
the input invalid. Invalid input raises an error that a `catch` node can
handle, and the queue stays as it is.

### What a number does

Say the control node receives `3`:

| Stored messages | What happens                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| 5               | The 3 oldest messages are sent. 2 stay stored.                                                           |
| 3               | All 3 are sent. The queue is empty and the count is used up.                                             |
| 1               | The 1 message is sent. The next 2 messages that arrive are passed straight through, the ones after that are stored again. |

A new number always replaces the rest of the previous one: after `10`, of
which 4 have been sent, a `2` means 2 more, not 8. To keep a queue open, send
a large number.

Several control nodes can point to the same queue, for example one in a
feedback loop and one for an operator. The most recent command applies.

## What survives what

| Event                                            | Stored messages | Remaining count | Already released messages |
| ------------------------------------------------ | --------------- | --------------- | ------------------------- |
| Deploy, disabling and enabling the flow          | kept            | kept            | not sent again            |
| Restart of Node-RED, reboot of the machine       | kept            | kept            | not sent again            |
| Crash or kill of the Node-RED process            | kept            | kept            | not sent again            |
| Power failure, crash of the operating system     | kept, except the last moments | state of a moment earlier | the last ones may be sent again |

Details:

- A message is handed to the operating system before the node finishes
  handling it, and the note that a message has been released is written
  before the message is sent. That is why a crash of Node-RED neither loses a
  stored message nor repeats a released one.
- The operating system is asked to flush the data to the disk about a tenth
  of a second after a change, for everything that happened in that time
  together. After a power failure, changes that were not flushed yet can be
  missing: a message stored just before, or the note that a message was
  released, in which case this message is sent again after the restart. Disks
  that acknowledge a flush without performing it widen this window.
- A `complete` node fires for a stored message once it has been flushed to
  disk. Use it when a flow must know that a message is safe.
- The queue releases at most one stored message per event loop turn, even
  when several control commands arrive together. Messages that have
  left the queue and are still travelling through the flow when Node-RED
  crashes are lost, as with any Node-RED flow. The queue cannot know whether
  the nodes behind it finished their work; it does not wait for
  acknowledgements.
- A release that was interrupted by a restart continues after the restart.

## What is stored

The whole message. Unlike JSON, the storage format keeps the type of

- `Buffer` and typed arrays,
- `Date`, `Map`, `Set`, `RegExp`, `BigInt` and `Error` objects,
- `undefined`, `NaN`, `Infinity`,
- circular and repeated references.

Some values cannot exist outside the running process: functions, sockets,
and the `msg.req` and `msg.res` objects of an `http in` node. They are
removed before a message is stored, and the node logs a warning that names
the removed properties (once for each kind of message). Objects of your own
classes come back as plain objects with the same properties.

For example, a Function node can send a payload containing both a measurement
and a callback. The queue retains the measurement and names the callback in
the warning. Stored errors retain their own enumerable data fields, including
`code` and `syscall`.

A message that is passed straight through, because nothing is waiting and
messages are still due, is not stored and is handed on untouched.

## Storage

Each queue has its own directory under the Node-RED user directory. A new
queue uses a directory name derived from its exact node ID, including case.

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

To keep the queues somewhere else, set `msgQueueDir` in `settings.js`. A
relative path is taken relative to the user directory.

```js
module.exports = {
    // ...
    msgQueueDir: "/var/lib/node-red/queues",
}
```

- The data is written to numbered files. The queue starts a new segment at
  around 8 MiB. A single larger message is stored whole in one segment.
  Used-up segments are removed after the release state is flushed to disk.
  An empty queue starts a fresh segment when a state write takes the active
  segment to 1 MiB or more.
- Memory use does not grow with the number of stored messages. When Node-RED
  starts, the stored data is read once, so a very large backlog makes the
  start take longer.
- Every record has a checksum. A record that was only partly written when the
  power failed is discarded on the next start. If a file is damaged in
  another way, the node logs an error, skips the unreadable messages and
  keeps the rest.
- If a message cannot be written, for example because the disk is full, the
  node reports an error. A `catch` node receives it together with the
  message, so the message is not lost silently.
- A failed write of the release state pauses the release before the affected
  message is sent. Once storage is available, a new positive release count
  starts the release again. A successfully stored input also resumes it if a
  release count is still pending.
- On Windows, Node.js can flush the segment files but cannot separately
  flush their directory entries. A power failure can therefore make a newly
  created queue directory or segment unavailable even after a file flush.
- The stored messages belong to the node id. Disabling the node or its flow
  keeps them. If you delete the node while it holds messages, they stay on
  disk and a warning names the directory: restoring the node brings them
  back, deleting the directory discards them. An empty queue leaves nothing
  behind. A node inside a subflow has separate storage for every instance of
  the subflow.
- To back up or move a queue, copy its directory while Node-RED is stopped.

### Queues created by a previous build

Before upgrading from a build that uses journal format 1, stop Node-RED and
back up the queue directories. This build reads format 1 and starts a format
2 segment for new writes. To return to the earlier build, restore its backup.

The queue reuses an existing journal when its old directory name identifies
the node unambiguously. Some old names could represent several IDs, for
example `line A` and `line_A`. Letter case can also be ambiguous on a
case-insensitive filesystem. If ownership is ambiguous, the node reports the
old path and the new path for its own ID and stops before opening the journal.

Stop Node-RED and back up the old directory. Establish which queue owns its
contents using your flow history or backups. With that ownership confirmed,
move the whole directory to that node's reported new path. If the destination
already exists, preserve both directories and resolve their contents separately.
If messages from separate queues were already mixed, recover the individual
queues from backups where possible.

Messages are stored in the serialisation format of Node.js (V8), which newer
Node.js versions can read. Empty the queues before you switch to an *older*
major version of Node.js.

## Status

The status of the queue node shows the stored messages and the count:

| Status                      | Meaning                                                    |
| --------------------------- | ---------------------------------------------------------- |
| `12 queued`                 | 12 messages are stored, nothing is being released          |
| `12 queued, releasing 5`    | a release is running                                       |
| `passing next 3`            | the queue is empty, the next 3 messages are passed through |
| `storage error, 12 queued`  | the last write failed, see the log                         |
| `storage unavailable`       | the storage directory cannot be used, see the log          |

The status is published at most four times per second, and once more when
the flows have started so that a `status` node receives it after a restart.
The control node shows its last command.

## Examples

The package comes with two example flows. In the editor, open
*Import → Examples → @compeso/node-red-contrib-msg-queue*.

- **01-basics**: store messages, release a number of them, stop, and empty
  the queue with a second control node.
- **02-one-at-a-time**: click *start* once to begin. Each finished job releases
  the next job. After a restart a saved count of 1 already allows a job through.
  If a job was interrupted, check its outcome. Click *start* to continue once
  the worker is idle and the queue has no release left.

## Limits

- The queue is first in, first out. There are no priorities, no expiry and no
  size limit; the disk is the limit.
- A control node inside a subflow can address a queue in the same subflow or
  on a flow tab. A queue inside a subflow cannot be addressed from outside.
- The queue is tied to one Node-RED user directory. It is not shared between
  Node-RED instances.

## Development

```bash
npm test             # unit tests, no Node-RED needed
npm run test:e2e     # installs the packed package into a real Node-RED and
                     # tests it across restarts and killed processes
```

`npm run test:e2e` uses the Node-RED found in `NODE_RED_DIR`, in
`node_modules/node-red` (`npm install --no-save node-red`) or in the global
npm directory.

## License

MIT
