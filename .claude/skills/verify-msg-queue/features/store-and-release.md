# Store and release

A `msg queue` node stores every message until a control node asks for a number of
them. It then sends the oldest ones, and passes the next arrivals straight through
if fewer were stored.

## Sub-features

- `store` keeps incoming messages and shows `<n> queued`.
- `release` sends the requested number, oldest first.
- `pass-through` hands new messages on while the number is not used up.
- `stop` ends the release with a 0.
- `reset` discards all stored messages and the remaining number.

## How to get to it (user POV)

- Send a message into the `msg queue` node, here with an inject button.
- Send a number in `msg.payload` to a `msg queue control` node.
- Send a message with `msg.reset`, whatever its value, to a control node.
- Follow the comments on the example tab `msg queue: basics`.

## Driving it with mq-verify

Preconditions:

- Fresh `mq launch`, all doctor lines `ok`.

- **Store.** Press `store 1-5`. Run `mq press "store 1-5"` and `mq wait vq "5 queued"`. Run `mq debug`: the sidebar is empty. Run `mq stored`: `vq` has `"payloads":[1,2,3,4,5]`.
- **Release a part.** Press `set 3`. Run `mq press "set 3"` and `mq wait vq "2 queued"`. Run `mq debug`: `out` received 1, 2, 3 in this order. Run `mq stored`: `vq` has `"payloads":[4,5]`. Run `mq shot release-part`.
- **Release more than stored.** Press `set 3` again. Run `mq press "set 3"` and `mq wait vq "passing next 1"`. Run `mq debug`: 4 and 5 were added.
- **Pass through.** Send two messages with one release left. Run `mq press "store 6" 2` and `mq wait vq "1 queued"`. Run `mq debug`: exactly one 6 was added, the second one is stored.
- **Stop.** Ask for 3, one of which is stored, then stop. Run `mq press "set 3"` and `mq wait vq "passing next 2"`, then `mq press "set 0"` and `mq wait vq "0 queued"`. Run `mq press "store 6"` and `mq wait vq "1 queued"`: it is stored again.
- **Reset.** The button sends `msg.reset` = `false`; only its presence counts. Run `mq press "reset"`, `mq wait vq "0 queued"` and `mq wait "ctl set" "queue emptied"`. Run `mq stored`: `vq` has `"queued":0,"remaining":0`.
- **Example tab.** Run `mq press "message" 6`, `mq wait "my queue" "6 queued"`, `mq press "release 5"`, `mq wait "my queue" "1 queued"`, `mq press "release 1"`, `mq wait "my queue" "0 queued"`, `mq press "message"`, `mq press c0ffee0000000108` and `mq wait c0ffee0000000109 "queue emptied"`. Run `mq debug`: `released` received six ascending timestamps.
- **Proof.** Run `mq shot basics`.

## Gotchas

- The queue publishes its status at most every 250 ms. Use `mq wait`, not a single look.
- `mq debug` shows everything since the page was loaded. Run `mq debug clear` before you count.
- `0 queued` also is the state of a fresh queue. After a reset, check the control node's `queue emptied` as well.
- `empty the queue` is the label of two buttons, hence the id `c0ffee0000000108`.
