# Changelog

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
  names those properties in a warning. The queue writes journal format 2
  and reads formats 1 and 2.
- A failed release-state write pauses output. Each stored input awaiting a
  flush receives a completion or an error. Recovery reports damaged segments
  and checks all format versions before repairing files.
- Distinct node IDs have separate queue directories. An ambiguous directory
  from an earlier build requires manual assignment. The README describes
  how to identify and move it.
- Release counts apply as soon as received. Multiple commands share the
  one-message-per-event-loop limit for stored messages. A count supplied as
  text must contain digits only.
- English and German help texts and messages.
- Two example flows, including a manually started worker that processes one
  job at a time across restarts.
- Requires Node.js `>=22.0.0` and Node-RED `>=4.0.0`. No dependencies.
