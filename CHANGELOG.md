# Changelog

## 0.1.0 (unreleased)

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
  BigInts. Parts that cannot be stored, such as `msg.req` and `msg.res`, are
  removed with a warning.
- English and German help texts and messages.
- Two example flows.
- Requires Node.js `>=22.0.0` and Node-RED `>=4.0.0`. No dependencies.
