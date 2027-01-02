# Persistence

Stored messages and the remaining number survive a deploy, a restart and a killed
Node-RED. A released message is not sent again. Deleting a queue that still holds
messages keeps them on disk, and restoring the node brings them back.

## Sub-features

- `keep-deploy` keeps messages when flows are deployed.
- `keep-restart` keeps messages and the number across a clean restart.
- `keep-kill` keeps both when the process dies.
- `delete-filled` warns, names the directory and keeps the messages.
- `delete-empty` removes the directory of an empty queue.

## How to get to it (user POV)

- Click *Deploy* after a change.
- Restart Node-RED, or let it crash.
- Delete a `msg queue` node, deploy, undo, deploy again.

## Driving it with mq-verify

Preconditions:

- Fresh `mq launch`, all doctor lines `ok`. All queues are empty.

- **Deploy.** Rename the queue while it holds messages. Run `mq press "store 1-5"`, `mq wait vq "5 queued"`, `mq open vq`, `mq set "#node-input-name" "vq2"`, `mq close done` and `mq deploy`: `deployed`. Run `mq wait vq2 "5 queued"`. Run `mq stored`: the queue is now named `vq2` and has `"payloads":[1,2,3,4,5]`.
- **Kill with messages.** Run `mq press "set 3"`, `mq wait vq2 "2 queued"` and `mq restart kill`: the log line of `vq2` says `restored from disk: 2 queued message(s), 0 still to release`. Run `mq wait vq2 "2 queued"`. Run `mq debug`: empty, nothing was sent again.
- **Kill with a number.** Run `mq press "set 3"`, `mq wait vq2 "passing next 1"` and `mq restart kill`: `0 queued message(s), 1 still to release`. Run `mq wait vq2 "passing next 1"`.
- **Clean restart.** Run `mq restart`: the same line. Run `mq press "store 6" 2` and `mq wait vq2 "1 queued"`: one passed through, one stored. Run `mq log "[debug:out]"`: 1, 2, 3, 4, 5, 6, each once.
- **Delete a filled queue.** Run `mq press "message" 3`, `mq wait "my queue" "3 queued"`, `mq select "my queue"`, `mq key Delete` and `mq deploy`: the editor asks, because two control nodes lost their queue. Run `mq click ".red-ui-notification button" "Confirm deploy"` and `mq wait c0ffee0000000107 "queue not found"`. Run `mq log "still held"`: one warning with `3 message(s)` and the directory. Run `mq stored`: `my queue` still has three payloads. Run `mq shot queue-deleted`.
- **Restore it.** Click the flow tab, so that undo acts on the canvas. Run `mq show "msg queue: basics"`, `mq key z mod` and `mq deploy`: `deployed`. Run `mq wait "my queue" "3 queued"`. Run `mq press "release 5"`, `mq wait "my queue" "passing next 2"` and `mq debug`: three ascending timestamps from `released`.
- **Delete an empty queue.** Run `mq press c0ffee0000000108`, `mq wait "my queue" "0 queued"`, `mq select "my queue"`, `mq key Delete`, `mq deploy`, `mq click ".red-ui-notification button" "Confirm deploy"` and `mq wait c0ffee0000000107 "queue not found"`. Run `mq stored`: there is no `my queue` any more.
- **Proof.** Keep `mq stored` from before and after, and `mq log "restored from disk"`.

## Gotchas

- `restart` reloads the page, so the debug sidebar starts empty. Messages that leave a queue before the page is back appear only in the log: the debug nodes of the `verify` tab also write there, those of the examples do not.
- Undo does not survive a page load. Do not restart between deleting and restoring.
- Undo and Delete act on the canvas only while it has the focus. Clicking *Deploy* or a button of a question takes the focus away: undo then does nothing, without an error, and the next `mq deploy` says `nothing to deploy`. Run `mq show <tab>` first.
- A power failure cannot be simulated this way: after SIGKILL the operating system still writes what the process handed over.
