---
name: verify-msg-queue
description: Verify the Node-RED nodes of this repository (msg queue, msg queue control) in a real Node-RED editor. Starts an isolated Node-RED with a headless Chrome, presses inject buttons, edits and deploys nodes, restarts or kills Node-RED, and captures screenshots, debug output, log and stored files. Use it to prove that a change to nodes/, lib/, locales or examples works for a user, to reproduce a reported behavior, to check a packed .tgz, or when asked to run, try or screenshot the nodes.
---

# Verify msg-queue

A user touches this package in the Node-RED editor: they wire a `msg queue` node,
release messages through a `msg queue control` node and read the node status and
the debug sidebar. Messages must survive restarts, so the files on disk matter as
much as the screen.

Everything goes through one script. Run it from the repository root. Shell
functions do not survive between separate tool calls, so define this one again in
each call:

```bash
mq() { .claude/skills/verify-msg-queue/scripts/mq-verify.js "$@"; }
```

`mq` without arguments prints all commands. The recipes are in
[features/README.md](features/README.md): read that index, then follow the file
of the feature you changed.

This skill complements the tests, it does not replace them. `npm test` covers
the storage with injected faults, and `npm run test:e2e` covers the runtime over
HTTP including kills in the middle of a release. Neither opens the editor.

## Launch

```bash
mq launch
```

About 5 seconds. It picks a free port, creates an empty user directory, links
this checkout into it, loads the two example flows and the `verify` tab
([fixtures/verify-tab.json](fixtures/verify-tab.json), scaffolding of this skill),
starts Node-RED and Chrome, waits until the flows run and the editor has loaded,
and runs the doctor. It is ready when every line starts with `ok`.

- `--tarball <file.tgz>` installs a packed archive instead of linking the
  checkout. Use it to verify what will be published, or an older version as a
  baseline. Linked code finds files that `package.json` forgot to pack.
- `--lang de` runs editor, statuses and log in German. Default: `en-US`.
- `--examples-only` leaves out the `verify` tab.

Needs Node.js 22 or later, Chrome or Chromium (`CHROME_PATH` if it is in an
unusual place) and a Node-RED that `npm run test:e2e` would also find:
`NODE_RED_DIR`, `node_modules/node-red` or the global one. Node-RED 4.0.0 does
not start on Node.js 26.

Runs are isolated from each other by port, user directory and Chrome profile.
With more than one active run, every command needs `--run <id>`; `mq runs` lists
them. **Never drive a Node-RED you did not launch here.** Port 1880 is the
developer's own instance, and port 1890 (`npm run dev`) uses one fixed user
directory that the developer may have open.

## Doctor

```bash
mq doctor
```

Read-only, exit code 1 on any `FAIL`. Checks that the Node-RED and Chrome
processes are the ones this run started, that the port answers with the title of
this run, that both node types are loaded from the expected version, that no file
in `lib` or `nodes` is newer than the running process, and that the editor shows
no error or open question.

Run it first when anything looks odd. After editing `lib` or `nodes`, run
`mq restart`: Node-RED caches the code, the node HTML and the texts.

## Drive

| Step | Command |
| --- | --- |
| See all queue, control and inject nodes | `mq nodes`, `mq nodes INVALID`, `mq nodes "not deployed"` |
| Click an inject button | `mq press "store 1-5"` |
| Assert a node status | `mq wait vq "5 queued"` |
| Read the released messages | `mq debug`, `mq debug clear` |
| Read what is on disk | `mq stored` |
| Read the log | `mq log "[msg-queue:vq]"` |
| Edit a node | `mq open <node>`, `mq set <selector> <value>`, `mq close done` |
| Add or delete a node | `mq add msg-queue 200 560`, `mq select <node>` then `mq key Delete` |
| Undo | `mq key z mod` (`mod`: cmd on macOS, ctrl elsewhere); after a deploy first `mq show <tab>`, which gives the canvas the focus |
| Deploy | `mq deploy`; answer a question with `mq click ".red-ui-notification button" "Confirm deploy"` |
| Restart | `mq restart` (clean, SIGINT), `mq restart kill` (SIGKILL) |
| Anything else in the editor | `mq click <selector> [<text>]`, `mq text <selector>` |

Name a node by its label or its id. Ids are stable in the examples and the
fixture; labels such as `empty the queue` exist on two tabs and are refused with
a list of the candidates.

Use `mq eval` to read from the page, never to change it: setting a node property
or calling a node method proves nothing about what a user can do.

## Evidence

Everything lands in `.dev/verify/evidence/<run id>/` (ignored by git):

- `transcript.log`: every command with its output, written automatically,
  failures included. `mq note "<text>"` adds a remark, such as the feature ID.
- `node-red.log`: the complete log across all restarts.
- `<name>.png`: from `mq shot <name>`. The header shows the run id.

A proof holds when it

- uses the path of a user: buttons, dialogs, the Deploy button;
- shows the action and the result, so read the state before and after;
- confirms the side effect separately: `mq stored` opens a copy of the queue
  files, independent of the running node and of the status it displays;
- uses `mq restart kill` for claims about a crash. A clean restart closes the
  files properly and does not test them.

Look at the screenshots you cite. A `wait` whose text was already shown before
the action passes without proving it; check `mq stored` or `mq debug` as well.

## Cleanup

```bash
mq stop
```

Ends exactly the two processes of the run (known by process id and start time)
and removes `.dev/verify/runs/<run id>` with the user directory and the queues.
The evidence stays. Run it after every attempt, also after a failed one; a failed
`launch` cleans up by itself. `mq runs` must report `(no active runs)` at the end.
