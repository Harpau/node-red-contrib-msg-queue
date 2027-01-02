# Editor

The editor lets a user add the nodes, choose the queue and the number in the
dialog, and marks a control node that cannot work. Examples can be imported, and
dialogs, statuses and help exist in English and German.

## Sub-features

- `queue-dialog` lists the control nodes of a queue.
- `control-dialog` offers all reachable queues, both kinds of number and both effects, with a fitting tip.
- `validate` marks a control node without a queue or with an unusable number.
- `follow` updates markers and labels when a queue is deleted or restored.
- `deploy-question` asks before nodes are deployed that are not configured properly.
- `import` adds an example; a copy points to its own queue.
- `help` shows the description of a node.
- `german` shows all texts in German.

## How to get to it (user POV)

- Palette, category *function*: `msg queue`, `msg queue control`.
- Double-click a node.
- Main menu, *Import* (ctrl/cmd-i), *Examples*.
- Select a node and open the help sidebar (ctrl-g h).
- A browser whose preferred language is German.

## Driving it with mq-verify

Preconditions:

- Fresh `mq launch`, all doctor lines `ok`.

- **Queue dialog.** Run `mq open vq`: `Controls` lists `ctl set`, `ctl add` and `ctl fixed 1`, and the width is about 500 px. Run `mq shot queue-dialog` and `mq close cancel`.
- **Add a control node.** Drag it from the palette. Run `mq show verify` and `mq add "msg-queue control" 200 560`: it arrives `INVALID`. Run `mq deploy`: the editor asks and names this node. Run `mq shot deploy-question` and `mq click ".red-ui-notification button" "Cancel"`.
- **Choose the queue.** Run `mq open "msg queue control"`: `Queue` offers `my queue [msg queue: basics]`, `jobs [msg queue: one at a time]` and `vq`, and nothing is chosen. Run `mq set "#node-input-msg-queue-target" "my queue [msg queue: basics]"`.
- **Choose a fixed number.** Run `mq click ".red-ui-tray .red-ui-typedInput-type-select"` and `mq click ".red-ui-typedInput-options a" "fixed number"`. Run `mq set ".red-ui-tray .red-ui-typedInput-input" "1x"`: `Number` is `INVALID`. Run `mq shot invalid-number`. Run `mq set ".red-ui-tray .red-ui-typedInput-input" "2"`: no longer `INVALID`, and the tip starts with `Every message makes the queue release this number`.
- **Choose the effect.** Run `mq set "#node-input-mode" "is added to the remaining number"`: the tip now says `in addition to those it still has to release`. Run `mq close done`. Run `mq nodes "release 2 more: my queue"`: this is the label of the new node, without `INVALID`. Run `mq deploy`: `deployed`, without a question.
- **Follow a deleted queue.** Run `mq select "my queue"`, `mq key Delete` and `mq nodes INVALID`: the two unnamed control nodes of the basics tab and `release 2 more`. Run `mq key z mod` and `mq nodes INVALID`: nothing.
- **Import an example.** Run `mq key i mod`, `mq click "#red-ui-clipboard-dialog-import-tabs a" "Examples"`, `mq click ".red-ui-treeList-label" "@compeso/node-red-contrib-msg-queue"`, `mq click ".red-ui-treeList-label" "02-one-at-a-time"`, `mq shot import` and `mq click ".ui-dialog-buttonset button" "Import"`. The example is already loaded, so the editor asks. Run `mq click ".red-ui-notification button" "Import copy"` and `mq nodes "not deployed"`: a second `jobs` with two control nodes, none `INVALID`.
- **The copy has its own queue.** Run `mq eval "RED.nodes.filterNodes({type: 'msg-queue control'}).filter((n) => n.changed).map((n) => RED.nodes.node(n.queue).changed)"`: `true` twice, both point to the new `jobs`. Run `mq deploy` and `mq log "[msg-queue:jobs]"`: the last two lines name two different directories.
- **Help.** Run `mq select vq`, `mq key g ctrl`, `mq key h` and `mq text ".red-ui-sidebar-help-stack .red-ui-help"`: starts with `msg queue` and `Stores incoming messages on disk`. Run `mq shot help`.
- **German.** End this run with `mq stop` and start `mq launch --lang de`. Run `mq open "ctl fixed 1"`: the labels are `Anzahl` and `Wirkung`. Run `mq close cancel`, `mq press "store 1-5"` and `mq wait vq "5 gespeichert"`. Run `mq shot german`.

## Gotchas

- `mq add` needs the target position inside the visible canvas and free of other nodes. Coordinates count from the top left corner of the canvas.
- With an open dialog the canvas is covered. `mq` then reports that the element is `covered by` something; run `mq close cancel`.
- The dialog writes the typed number into the hidden field `#node-input-count`. Type into `.red-ui-typedInput-input`.
- The import dialog also lists examples of packages that are installed next to a global Node-RED. They come from the machine, not from this repository.
- A subflow instance shows the marker of an invalid node inside it only since Node-RED 5.0.10.
