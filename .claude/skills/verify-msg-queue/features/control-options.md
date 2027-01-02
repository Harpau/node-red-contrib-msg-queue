# Control options

A control node takes its number from `msg.payload` or from a fixed number in its
settings, and either replaces the remaining number or adds to it. An invalid
number is an error for a `catch` node and leaves the queue as it was.

## Sub-features

- `replace` lets a new number take the place of the remaining one.
- `add` increases the remaining number; 0 changes nothing.
- `fixed` releases the number of the settings for every message and ignores `msg.reset`.
- `invalid` rejects anything that is not a whole number of 0 or more.

## How to get to it (user POV)

- Dialog of a control node, field `Number`: `msg.payload` or `fixed number`.
- Dialog of a control node, field `Effect`: `replaces the remaining number` or `is added to the remaining number`.
- On the `verify` tab: `ctl set`, `ctl add` and `ctl fixed 1`.

## Driving it with mq-verify

Preconditions:

- Fresh `mq launch`, all doctor lines `ok`. `vq` is empty.

- **Replace.** Run `mq press "add 2"`, `mq wait vq "passing next 2"`, `mq press "set 3"` and `mq wait vq "passing next 3"`: 3, not 5.
- **Add.** Run `mq press "add 2"` and `mq wait vq "passing next 5"`. The control node shows its command: `mq wait "ctl add" "release 2 more"`.
- **Add 0.** Run `mq press "add 0"`, `mq wait "ctl add" "release 0 more"` and `mq wait vq "passing next 5"`. Run `mq stored`: `vq` has `"remaining":5`.
- **Replace with 0.** Run `mq press "set 0"` and `mq wait vq "0 queued"`.
- **Fixed number.** The message carries payload 99 and `msg.reset`; neither counts. Run `mq press "store 1-5"`, `mq press "done job with reset"`, `mq wait "ctl fixed 1" "release 1"` and `mq wait vq "4 queued"`. Run `mq stored`: `vq` has `"payloads":[2,3,4,5]`.
- **Invalid number.** The button sends the text `five`. Run `mq debug clear`, `mq press "set five"` and `mq debug`: only `caught` received a message, `msg.payload must be a whole number of 0 or more, but is "five"`. Run `mq stored`: `vq` still has `"payloads":[2,3,4,5]` and `"remaining":0`.
- **Proof.** Run `mq shot control-options`.

## Gotchas

- An error that no `catch` node on its tab handles appears in red in the debug sidebar and in the log. The `verify` tab has a `catch` node, the example tabs have none.
- After an invalid number the control node keeps showing its previous command.
