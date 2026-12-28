# Persistent message queue for Node-RED

Stores messages on disk and releases a counted number of them on demand. The
stored messages survive a deploy, a restart of Node-RED, a reboot and a crash.

![A flow in which inject nodes release messages from a msg queue node through a msg queue control node](https://raw.githubusercontent.com/Harpau/node-red-contrib-msg-queue/main/docs/images/basics.png)

Use it to

- work through jobs one at a time: the next one starts when the last one is done,
- hold messages back while a target system is down, and send them on later,
- release messages in batches, by hand or on a schedule,
- keep messages that must not get lost when Node-RED restarts.

The package contains two nodes and has no dependencies.

| Node                | Type in flow files  | Purpose                                                                           |
| ------------------- | ------------------- | --------------------------------------------------------------------------------- |
| `msg queue`         | `msg-queue`         | Stores every incoming message and sends messages on in the order of their arrival. |
| `msg queue control` | `msg-queue control` | Tells a queue how many messages to release, or empties it.                        |

## Installation

In the Node-RED editor, open *Manage palette → Install* and search for
`@compeso/node-red-contrib-msg-queue`. Or install the package in your Node-RED
user directory and restart Node-RED:

```bash
npm install @compeso/node-red-contrib-msg-queue
```

Requires Node.js `>=22.0.0` and Node-RED `>=4.0.0`.

## Quick start

1. Place a `msg queue` node between the source of your messages and the node
   that processes them, and deploy. The queue now stores every message; its
   status shows for example `12 queued`.
2. Add a `msg queue control` node and select the queue in its settings. Connect
   an `inject` node that sends a number in `msg.payload`, for example `5`.
3. Deploy and click the `inject` node. The five oldest messages leave the queue.

## Examples

In the editor, open *Import → Examples → @compeso/node-red-contrib-msg-queue*.

- **01-basics**: store messages, release a number of them, stop, and empty the
  queue with a second control node. The picture above shows its first part.
- **02-one-at-a-time**: each finished job releases the next one, through a
  control node with the fixed number 1. Click *start* once to begin. After a
  restart the queue continues by itself if it was waiting for a job. If a job
  was interrupted, check its outcome first, then click *start*.

## Controlling a queue

| Message to the control node | Effect                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------- |
| `msg.payload` = `5`         | The queue releases 5 messages. The number replaces what was left of an earlier number.  |
| `msg.payload` = `0`         | The queue stops releasing at once.                                                      |
| `msg.reset` (any value)     | The queue discards all stored messages and stops releasing. `msg.payload` is ignored.   |

Instead of `msg.payload`, a control node can send a **fixed number** from its
settings. Then every message is the command, whatever it contains. This suits
feedback loops and buttons: wire the end of the processing straight to a control
node with the fixed number 1, and each finished message requests the next one.

With the setting **Effect**, a number can also be **added** to the remaining
one instead of replacing it. A `0` then changes nothing.

A new queue starts with 0: it only stores until it receives its first number.
Say the control node then receives `3`:

| Stored messages | What happens                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| 5               | The 3 oldest messages are sent. 2 stay stored.                                                            |
| 3               | All 3 are sent. The queue is empty and the number is used up.                                             |
| 1               | The 1 message is sent. The next 2 that arrive are passed straight through, later ones are stored again.   |

- **Numbers replace each other**, unless the control node is set to add them.
  After `10`, of which 4 have been sent, a `2` means 2 more, not 8. A control
  node that adds makes it 8. To keep a queue open, send a large number.
- **Valid numbers** are whole numbers from 0 to 9,007,199,254,740,991, also as a
  string of digits such as `"5"`. Anything else, including a string with spaces
  or a line break, is an error that a `catch` node can handle. The queue stays
  as it is.
- **Several control nodes** can point to one queue, for example one in a
  feedback loop and one for an operator. Their commands apply in the order of
  their arrival. The queue can be on any flow tab.
- **`msg.reset` works with any value**, even `false`. If processed messages are
  fed back to a control node, use a fixed number: it ignores `msg.reset`.
  Otherwise a message that happens to have this property empties the queue.
- **Several workers on one queue**: end each worker with a control node that
  *adds* the fixed number 1. To begin, send the number of workers once, with a
  control node that replaces the number. Do not use *replaces* for the workers:
  two requests would count as one if the second arrived before the first had
  been used, for example while the queue is empty.

## What survives what

| Event                                        | Stored messages               | Remaining number         | Released messages               |
| -------------------------------------------- | ----------------------------- | ------------------------ | ------------------------------- |
| Deploy, disabling and enabling the flow      | kept                          | kept                     | not sent again                  |
| Restart of Node-RED, reboot of the machine   | kept                          | kept                     | not sent again                  |
| Crash or kill of the Node-RED process        | kept                          | kept                     | not sent again                  |
| Power failure, crash of the operating system | kept, except the last moments | state of a moment before | the last ones may be sent again |

- The data is flushed to the disk about a tenth of a second after a change. A
  power failure can take what happened in that time. A `complete` node fires
  for a stored message once it is safely on disk.
- A release that was interrupted by a restart continues afterwards.
- The queue does not wait for the nodes behind it. A message that has left the
  queue and is still travelling through the flow when Node-RED crashes is lost,
  as in any Node-RED flow.

## What is stored

The whole message, with its original `_msgid`. Unlike JSON, the storage format
keeps Buffers, typed arrays, `Date`, `Map`, `Set`, `RegExp`, `BigInt` and
`Error` objects, `undefined`, `NaN`, and circular references.

- **Functions, sockets and the like** cannot exist outside the running process.
  They are removed before a message is stored, and a warning names the removed
  properties. An object that contains nothing else is removed as a whole.
  Objects of your own classes come back as plain objects.
- **HTTP requests**: this also applies to `msg.req` and `msg.res` of an
  `http in` node. A stored request can no longer be answered. Send the response
  with an `http response` node before the message enters the queue.
- **Messages that are passed straight through** are not stored and stay
  untouched.

## Where messages are stored

Each queue has its own directory under `msg-queue` in the Node-RED user
directory. To keep the queues somewhere else, set `msgQueueDir` in
`settings.js`. A relative path starts at the user directory.

```js
module.exports = {
    // ...
    msgQueueDir: "/var/lib/node-red/queues",
}
```

The log names the directory of each queue when Node-RED starts. The file
`queue.json` in a directory contains the ID and the name of the node it belongs
to.

- **Privacy**: messages are stored without encryption, including any passwords
  or tokens they contain. Only the account that runs Node-RED can read the
  directories and files that a queue creates. On Windows the access rights of
  the parent directory apply. Queues created by version 0.1.1 or earlier can be
  readable for other accounts. This command restricts them:

  ```bash
  chmod -R go-rwx ~/.node-red/msg-queue
  ```

- **Disk space**: there is no size limit except the disk. If a message cannot be
  written, a `catch` node receives the error together with the message. Stored
  messages can still be released or discarded on a full disk: each queue keeps
  64 KiB in reserve for that. Once it uses the reserve, it accepts new messages
  only when there is space for the reserve again. Storage, linked below, names
  the file systems on which this can fail.
- **Deleting a queue**: the messages belong to the node. If you delete a node
  that still holds messages, they stay on disk and a warning names the
  directory. Restoring the node brings them back. An empty queue leaves nothing
  behind.

[Storage](https://github.com/Harpau/node-red-contrib-msg-queue/blob/main/docs/STORAGE.md)
describes the directory names, the files, backups and what happens when a disk
fails.

## Status

| Status of the queue        | Meaning                                                      |
| -------------------------- | ------------------------------------------------------------ |
| `12 queued`                | 12 messages are stored, nothing is being released            |
| `12 queued, releasing 5`   | 12 messages are stored, 5 are still to be released           |
| `passing next 3`           | the queue is empty, the next 3 messages are passed through   |
| `storage error, 12 queued` | the last write failed, see the log                           |
| `storage unavailable`      | the storage directory cannot be used, see the log            |

The control node shows its last command, or `queue not found` if its queue does
not exist or is disabled.

A `status` node receives the numbers of a queue separately, as
`msg.status.queued` and `msg.status.remaining`, for example to raise an alarm
when a queue grows too long. They are missing while the storage is unavailable.

## Limits

- First in, first out: there are no priorities and no expiry.
- A control node inside a subflow can address a queue in the same subflow or on
  a flow tab. A queue inside a subflow cannot be addressed from outside. Every
  instance of a subflow has its own queue.
- A queue belongs to one Node-RED instance. If a second one is started with the
  same storage directory, its queues stay closed until the first one has ended.
  This cannot be detected between different machines or containers, so never let
  them share a storage directory.
- Empty the queues before you switch to an *older* major version of Node.js or
  an older version of this package: it may not be able to read the stored
  messages.

## More

- [Changelog](https://github.com/Harpau/node-red-contrib-msg-queue/blob/main/CHANGELOG.md)
- [Storage](https://github.com/Harpau/node-red-contrib-msg-queue/blob/main/docs/STORAGE.md)
- [Development](https://github.com/Harpau/node-red-contrib-msg-queue/blob/main/docs/DEVELOPMENT.md)
- [Report a problem](https://github.com/Harpau/node-red-contrib-msg-queue/issues)

The node help and all messages are available in English and German.

MIT License
