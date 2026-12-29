# Changelog

## 0.4.0 (2026-12-29)

- A control node can add to the remaining number instead of replacing it, with
  the new setting *Effect*. This way several workers can share a queue: each
  requests its next message with the fixed number 1, and no request gets lost.
  Existing control nodes replace the number as before. Earlier releases do not
  know the setting: after going back to one, every control node replaces the
  number.
- A deploy no longer reads the stored messages of a queue again. With a large
  backlog this blocked Node-RED for a moment. A restart of Node-RED still reads
  them once.
- A queue also works on file systems that cannot flush directories, for example
  some network drives and shared folders of virtual machines. Until now it
  showed *storage unavailable* there. It logs a warning, because a power
  failure can make a newly created file unavailable on them.
- The editor names the input and the output of the nodes when the mouse is over
  them.

## 0.3.0 (2026-12-28)

- A message can no longer smuggle data into a queue. A sender could hide
  complete storage records in a message. If exactly this message was damaged
  on disk or only partly written in a power failure, the next start took the
  hidden records for real ones: it released forged messages, skipped stored
  ones or changed the number to release. Messages that contain such data are
  now stored in a masked form. This applies to messages stored from this
  version on; messages that are already in a queue stay as they are.
- A queue that holds such a message uses version 3 of the storage format,
  which earlier releases refuse to open without changing it. All other queues
  can still be read by earlier releases.

## 0.2.0 (2026-12-27)

- A control node can send a fixed number from its settings instead of
  `msg.payload`. Every message is then the command, and its content, including
  `msg.reset`, is ignored. A feedback loop no longer needs a `change` node; the
  example `02-one-at-a-time` shows it. Existing control nodes work as before.
- A full disk no longer blocks a queue: stored messages can still be released
  and discarded. Each queue keeps 64 KiB in reserve for that. While the reserve
  is in use, new messages are rejected with an error. `docs/STORAGE.md` names
  the file systems on which this can fail.
- A queue that another Node-RED process on the same machine has open stays
  closed, with an error that names the process, and opens by itself once the
  other process has ended. Until now both wrote to the same files.
- A `status` node receives the numbers of a queue as `msg.status.queued` and
  `msg.status.remaining`.
- The log names the directory of each queue at the start, and the new file
  `queue.json` in the directory names the node it belongs to.
- New queues are private: only the account that runs Node-RED can read their
  directories and files (modes 700 and 600). Directories and files of
  existing queues keep their access rights; the README shows the command that
  restricts them. On Windows nothing changes.
- An object of which nothing can be stored is removed as a whole. This applies
  to `msg.res` of an `http in` node, of which an empty object used to remain.
  An `http response` node behind the queue now reports "No response object"
  as it should, and the warning names `msg.res` instead of its more than
  twenty functions.
- Flows with more than ten queues or control nodes no longer print a
  `MaxListenersExceededWarning` when Node-RED starts.
- A message or command that reaches a queue while it is being stopped is
  rejected with an error that says so.
- The help texts explain feedback loops, several workers on one queue, stored
  HTTP requests and the privacy of stored messages. The README starts with a
  quick start; details of the storage moved to `docs/STORAGE.md`.

## 0.1.1 (2026-12-09)

- Editor: a control node shows the invalid marker and its default label as
  soon as its queue is deleted or moved out of reach, and the deploy
  confirmation lists it. It is valid again when the queue is restored or
  imported. Until now the editor showed this only after a reload. The label
  also follows a renamed queue at once.
- Editor: the dialog of a queue lists only the control nodes that can reach
  the queue.

## 0.1.0 (2026-12-09)

First version.

- `msg queue`: stores incoming messages on disk and releases them in the
  order of their arrival. Stored messages and the remaining release count
  survive a deploy, a restart of Node-RED, a reboot and a crash of the
  Node-RED process.
- `msg queue control`: sets the number of messages a queue releases with a
  number in `msg.payload`. A new number replaces the previous one, `0` stops
  the release, `msg.reset` empties the queue. Any number of control nodes can
  point to one queue.
- Messages keep their types on disk, including Buffers, Dates, Maps, Sets and
  BigInts. Error objects retain their own enumerable data fields. The queue
  removes properties that cannot be stored from Function-node messages and
  names those properties in a warning.
- A failed release-state write pauses output. Each stored input awaiting a
  flush receives a completion or an error. Recovery reports damaged segments
  and checks all format versions before repairing files.
- Distinct node IDs have separate queue directories.
- Release counts apply as soon as received. Multiple commands share the
  one-message-per-event-loop limit for stored messages. A count supplied as
  text must contain digits only.
- English and German help texts and messages.
- Two example flows, including a manually started worker that processes one
  job at a time across restarts.
- Requires Node.js `>=22.0.0` and Node-RED `>=4.0.0`. No dependencies.
