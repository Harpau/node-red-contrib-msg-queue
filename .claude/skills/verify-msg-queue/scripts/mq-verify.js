#!/usr/bin/env node
"use strict";

/*
 * Drives the msg-queue nodes in a real Node-RED editor, for verification.
 *
 * `launch` starts a Node-RED of its own and a headless Chrome of its own. Every
 * other command connects to that Chrome over the DevTools protocol, acts with
 * real mouse and keyboard events, prints what the editor shows and ends.
 * No dependencies: Node.js >= 22 has fetch and WebSocket.
 *
 * Run without arguments for the list of commands.
 */

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const SKILL = path.resolve(__dirname, "..");
const ROOT = path.resolve(SKILL, "..", "..", "..");
const { locateNodeRed, NPM_OPTIONS, NOT_FOUND } = require(path.join(ROOT, "e2e", "node-red.js"));
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const BASE = path.join(ROOT, ".dev", "verify"); // .dev/ is ignored by git
const RUNS = path.join(BASE, "runs"); // scratch state, removed by `stop`
const EVIDENCE = path.join(BASE, "evidence"); // kept

const USAGE = `mq-verify.js <command> [arguments] [--run <id>]

  launch [--tarball <file.tgz>] [--lang de] [--examples-only]
                         start an isolated Node-RED and Chrome, print the run id
  doctor                 read-only check: is this instance worth driving?
  stop                   end both processes, remove the scratch state, keep the evidence
  runs                   list the active runs

  nodes [<text>]         queue, control and inject nodes: id, tab, label, status, validity
  press <node> [<times>] click the button of an inject node
  wait <node> <status>   wait (10 s) until the node shows exactly this status text
  debug [clear]          messages in the debug sidebar, oldest first
  stored [<text>]        what the files of every queue contain, read from a copy
  log [<text>]           lines of the Node-RED log that contain the text

  open <node>            double-click a node, print its dialog
  dialog                 print the open dialog
  set <selector> <value> fill a text field or choose an option of a select
  close done|cancel|delete
                         leave the dialog
  add <type> <x> <y>     drag a node from the palette to the canvas of the open tab
  select <node>          click a node once (then for example: key Delete)
  show <tab id|label>    open a flow tab; also gives the canvas the focus, for undo
  deploy                 click Deploy; prints a question of the editor instead, if one appears
  restart [kill]         end Node-RED (SIGINT, or SIGKILL) and start it again

  click <selector> [<text>]
                         click the first visible element (with exactly this text)
  key <key> [mod|ctrl|meta|shift ...]
                         press a key; mod is cmd on macOS and ctrl elsewhere
  text <selector>        visible text of all matching elements
  eval <expression>      read something from the editor page
  shot <name>            screenshot into the evidence directory
  note <text>            write a line into the transcript

<node> is a node id or an unambiguous label. Every command and its output is
appended to ${path.relative(process.cwd(), EVIDENCE) || "."}/<run id>/transcript.log.`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(description, check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) {
      return result;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await sleep(50);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  const found = candidates.find((file) => file && fs.existsSync(file));
  assert.ok(found, "Chrome was not found. Set CHROME_PATH to a Chrome or Chromium binary.");
  return found;
}

// --- Runs and processes ---------------------------------------------------

const runDir = (id) => path.join(RUNS, id);
const stateFile = (id) => path.join(runDir(id), "run.json");
const listRuns = () => (fs.existsSync(RUNS) ? fs.readdirSync(RUNS).filter((id) => fs.existsSync(stateFile(id))) : []);
const saveRun = (run) => fs.writeFileSync(stateFile(run.id), JSON.stringify(run, null, 2));

function loadRun(id) {
  const runs = listRuns();
  if (id === undefined) {
    assert.ok(runs.length > 0, "no active run; start one with: launch");
    assert.ok(runs.length === 1, `several active runs, choose one with --run <id>: ${runs.join(", ")}`);
    id = runs[0];
  }
  assert.ok(runs.includes(id), `no active run ${id}; active: ${runs.join(", ") || "none"}`);
  return JSON.parse(fs.readFileSync(stateFile(id), "utf8"));
}

/** Node-RED renames its process, so the command line does not identify it. The start time does. */
function processStart(pid) {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
  } catch (_) {
    return ""; // no such process
  }
}

/** Is this process still the one that this run started, and not a later one with the same id? */
const isOurs = (owned) => !!owned && processStart(owned.pid) === owned.start;

async function endProcess(owned, signal) {
  if (!isOurs(owned)) {
    return;
  }
  process.kill(owned.pid, signal);
  try {
    await until(`process ${owned.pid} to end`, () => !isOurs(owned), 15000);
  } catch (_) {
    process.kill(owned.pid, "SIGKILL");
    await until(`process ${owned.pid} to end`, () => !isOurs(owned), 5000);
  }
}

/** Returns the process id and start time, by which isOurs() knows the process again. */
function spawnDetached(command, args, logFile, cwd) {
  const log = fs.openSync(logFile, "a");
  const env = { ...process.env, NO_UPDATE_NOTIFIER: "1" };
  delete env.NODE_RED_HOME;
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  child.unref();
  return { pid: child.pid, start: processStart(child.pid) };
}

const nodeRedLog = (run) => path.join(run.evidence, "node-red.log");
const readLog = (run) => (fs.existsSync(nodeRedLog(run)) ? fs.readFileSync(nodeRedLog(run), "utf8") : "");

/** How often flows have started, in the languages that `launch` accepts. */
const LANGUAGES = ["en-US", "de"];
const flowStarts = (run) => (readLog(run).match(/Started flows|Flows sind gestartet/g) || []).length;

async function startNodeRed(run) {
  const before = readLog(run).length;
  const starts = flowStarts(run);
  run.nodeRedProcess = spawnDetached(process.execPath, [run.nodeRed.entry, "--userDir", run.userDir, "--settings", path.join(run.userDir, "settings.js")], nodeRedLog(run), run.userDir);
  run.startedAt = Date.now();
  saveRun(run);
  await until("Node-RED to start its flows", () => {
    assert.ok(isOurs(run.nodeRedProcess), `Node-RED ended during its start:\n${readLog(run).slice(before)}`);
    return flowStarts(run) > starts;
  }, 60000);
}

function writeUserDir(run, { tarball, examplesOnly }) {
  fs.mkdirSync(run.userDir, { recursive: true });
  fs.writeFileSync(path.join(run.userDir, "package.json"), JSON.stringify({ name: "msg-queue-verify-userdir", version: "0.0.0", private: true }));
  if (tarball) {
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--no-update-notifier", "--offline", path.resolve(tarball)], { ...NPM_OPTIONS, cwd: run.userDir });
  } else {
    const link = path.join(run.userDir, "node_modules", ...PACKAGE.name.split("/"));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(ROOT, link, "junction");
  }
  const title = `msg-queue verify ${run.id}`;
  const settings = `module.exports = {
  uiPort: ${run.port},
  uiHost: "127.0.0.1",
  flowFile: "flows.json",
  credentialSecret: false,
  lang: ${JSON.stringify(run.lang)}, // the node statuses; the editor follows the browser
  telemetry: { enabled: false, updateNotification: false },
  editorTheme: { tours: false, projects: { enabled: false }, page: { title: ${JSON.stringify(title)} }, header: { title: ${JSON.stringify(run.id)} } },
  logging: { console: { level: "info", metrics: false, audit: false } },
};
`;
  fs.writeFileSync(path.join(run.userDir, "settings.js"), settings);
  const sources = ["01-basics.json", "02-one-at-a-time.json"].map((name) => path.join(ROOT, "examples", name));
  if (!examplesOnly) {
    sources.push(path.join(SKILL, "fixtures", "verify-tab.json"));
  }
  fs.writeFileSync(path.join(run.userDir, "flows.json"), JSON.stringify(sources.flatMap((file) => JSON.parse(fs.readFileSync(file, "utf8"))), null, 2));
}

async function launch(options) {
  const nodeRed = locateNodeRed();
  assert.ok(nodeRed, NOT_FOUND);
  const chrome = findChrome();
  assert.ok(options.lang === undefined || LANGUAGES.includes(options.lang), `--lang takes one of: ${LANGUAGES.join(", ")}`);
  const id = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${process.pid}`;
  const run = { id, nodeRed, port: await freePort(), userDir: path.join(runDir(id), "userdir"), evidence: path.join(EVIDENCE, id), source: options.tarball ? path.resolve(options.tarball) : ROOT, lang: options.lang || "en-US" };
  fs.mkdirSync(run.evidence, { recursive: true });
  fs.mkdirSync(runDir(id), { recursive: true });
  saveRun(run);
  try {
    writeUserDir(run, options);
    await startNodeRed(run);
    const profile = path.join(runDir(id), "chrome");
    run.chromeProcess = spawnDetached(chrome, [
      "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1600,1000", "--no-first-run", "--no-default-browser-check",
      "--use-mock-keychain", "--password-store=basic", `--lang=${run.lang}`, `--accept-lang=${run.lang}`, "about:blank",
    ], path.join(runDir(id), "chrome.log"), runDir(id));
    saveRun(run);
    const portFile = path.join(profile, "DevToolsActivePort");
    run.debugPort = await until("Chrome to open its debugging port", () => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), 30000);
    saveRun(run);
    await withPage(run, (page) => loadEditor(run, page));
  } catch (err) {
    await stop(run);
    throw err;
  }
  return run;
}

async function stop(run) {
  await endProcess(run.chromeProcess, "SIGTERM");
  await endProcess(run.nodeRedProcess, "SIGINT");
  assert.ok(path.dirname(runDir(run.id)) === RUNS && run.id !== "");
  // Chrome's helper processes may write to the profile for a moment longer.
  fs.rmSync(runDir(run.id), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

// --- The editor page ------------------------------------------------------

async function withPage(run, use) {
  const targets = await (await fetch(`http://127.0.0.1:${run.debugPort}/json/list`)).json();
  const target = targets.find((entry) => entry.type === "page");
  assert.ok(target, "Chrome has no page");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("could not connect to Chrome"));
  });
  let lastId = 0;
  const waiting = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) {
        reject(new Error(message.error.message));
      } else {
        resolve(message.result);
      }
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      lastId += 1;
      waiting.set(lastId, { resolve, reject });
      socket.send(JSON.stringify({ id: lastId, method, params }));
    });
  /** Runs a function of this file in the page. */
  const run_ = async (fn, ...args) => {
    const expression = typeof fn === "string" ? fn : `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(", ")})`;
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description?.split("\n")[0] || exceptionDetails.text);
    }
    return result.value;
  };
  const mouse = (type, { x, y }, extra = {}) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, ...extra });
  const click = async (point, clicks = 1) => {
    await mouse("mouseMoved", point, { button: "none", buttons: 0 });
    for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
      await mouse("mousePressed", point, { clickCount });
      await mouse("mouseReleased", point, { clickCount });
    }
  };
  try {
    return await use({ send, run: run_, mouse, click });
  } finally {
    socket.close();
  }
}

async function loadEditor(run, page) {
  await page.send("Page.navigate", { url: `http://127.0.0.1:${run.port}/` });
  await until("the editor to load", () =>
    page.run(() => typeof RED !== "undefined" && !!RED.nodes && !!RED.nodes.getType && !!RED.nodes.getType("msg-queue") && document.querySelectorAll("#red-ui-workspace-chart .red-ui-flow-node-group").length > 0).catch(() => false), 60000);
  await until("the loading screen to go", () => page.run(() => !$("#red-ui-loading-progress").is(":visible")), 30000);
  await page.run(() => RED.actions.invoke("core:show-debug-tab"));
  await sleep(500);
}

// The functions in this object run in the page.
const inPage = {
  nodes: (types) => {
    const list = [];
    RED.nodes.eachNode((node) => {
      if (!types.includes(node.type)) {
        return;
      }
      const flow = RED.nodes.workspace(node.z) || RED.nodes.subflow(node.z);
      list.push({ id: node.id, type: node.type, tab: flow ? flow.label || flow.name : node.z, label: RED.utils.getNodeLabel(node), status: (node.status && node.status.text) || "", valid: node.valid !== false, changed: !!node.changed });
    });
    return list;
  },
  tabs: () => {
    return RED.nodes.getWorkspaceOrder().map((id) => ({ id, label: RED.nodes.workspace(id).label, active: RED.workspaces.active() === id }));
  },
  reveal: (id) => {
    RED.view.reveal(id, false);
  },
  /** Centre of the first visible match, and whether a click there would hit it. */
  point: (selector, root, text) => {
    const scope = root ? document.getElementById(root) : document;
    const element = scope && [...scope.querySelectorAll(selector)].find((candidate) => candidate.getClientRects().length > 0 && getComputedStyle(candidate).visibility !== "hidden" && (!text || candidate.innerText.trim() === text));
    if (!element) {
      return null;
    }
    if (!root) {
      element.scrollIntoView({ block: "nearest" });
    }
    const box = element.getBoundingClientRect();
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const hit = document.elementFromPoint(point.x, point.y);
    const group = root ? scope : element;
    return { ...point, hit: !!hit && (group.contains(hit) || hit.contains(element)), by: hit ? `${hit.tagName.toLowerCase()}#${hit.id}.${hit.getAttribute("class") || ""}` : "nothing" };
  },
  drawnStatus: (id) => {
    const label = document.getElementById(id)?.querySelector(".red-ui-flow-node-status-label");
    const node = RED.nodes.node(id);
    return label ? label.textContent : (node && node.status && node.status.text) || "";
  },
  debug: () => {
    return [...document.querySelectorAll(".red-ui-debug-content-list .red-ui-debug-msg:not(.hide)")].map((entry) => {
      const text = (selector) => entry.querySelector(selector)?.textContent.trim() || "";
      return [text(".red-ui-debug-msg-name").replace(/^node: /, ""), text(".red-ui-debug-msg-topic"), text(".red-ui-debug-msg-payload")].join(" | ");
    });
  },
  dialog: () => {
    const tray = [...document.querySelectorAll(".red-ui-tray")].pop();
    if (!tray) {
      return null;
    }
    const lines = [`[${tray.querySelector(".red-ui-tray-titlebar")?.innerText.trim().replace(/\s+/g, " ") || "dialog"}] ${Math.round(tray.getBoundingClientRect().width)} px wide`];
    for (const row of tray.querySelectorAll(".form-row, .form-tips")) {
      if (row.getClientRects().length === 0) {
        continue;
      }
      if (row.classList.contains("form-tips")) {
        lines.push(`tip: ${row.innerText.trim()}`);
        continue;
      }
      const label = row.querySelector("label")?.innerText.trim();
      const values = [];
      for (const field of row.querySelectorAll("input, select")) {
        const visible = field.getClientRects().length > 0;
        if (field.tagName === "SELECT") {
          values.push(`#${field.id} = "${field.selectedOptions[0]?.text}" of ${JSON.stringify([...field.options].map((option) => option.text))}`);
        } else if (visible || field.id.startsWith("node-input-")) {
          values.push(`#${field.id || "(typed input)"} = ${JSON.stringify(field.value)}${visible ? "" : " (hidden)"}`);
        }
        if (field.classList.contains("input-error")) {
          values[values.length - 1] += " INVALID";
        }
      }
      const rest = [...row.children].filter((child) => child.tagName !== "LABEL" && !child.matches("input, select")).map((child) => child.innerText.trim()).filter(Boolean);
      lines.push(`${label}: ${[...values, ...rest].join("; ")}`);
    }
    return lines.join("\n");
  },
  notifications: () => {
    return [...document.querySelectorAll(".red-ui-notification")].filter((entry) => entry.getClientRects().length > 0).map((entry) => entry.innerText.trim().replace(/\n+/g, "\n"));
  },
};

const QUEUE_TYPES = ["msg-queue", "msg-queue control", "inject"];

async function findNode(page, wanted) {
  assert.ok(wanted, "name a node by its id or label");
  const all = await page.run(inPage.nodes, [...QUEUE_TYPES, "debug", "catch", "split", "delay", "comment"]);
  const byId = all.find((node) => node.id === wanted);
  if (byId) {
    return byId;
  }
  const matches = all.filter((node) => node.label === wanted);
  const describe = (nodes) => nodes.map((node) => `\n  ${node.id}  ${node.type}  "${node.label}"  on "${node.tab}"`).join("");
  assert.ok(matches.length > 0, `no node "${wanted}"; there are:${describe(all.filter((node) => QUEUE_TYPES.includes(node.type)))}`);
  assert.ok(matches.length === 1, `"${wanted}" is ambiguous, use the id:${describe(matches)}`);
  return matches[0];
}

async function clickSelector(page, selector, { root, clicks, text } = {}) {
  let point = null;
  // Trays and menus slide in: wait until the target stands still and is on top.
  await until(`${selector} to be clickable`, async () => {
    const previous = point;
    point = await page.run(inPage.point, selector, root || null, text || null);
    return point && previous && point.hit && point.x === previous.x && point.y === previous.y;
  }).catch((err) => {
    throw new Error(point ? `${err.message}; covered by ${point.by}` : `${err.message}; no visible element matches`);
  });
  await page.click(point, clicks);
}

async function onNode(page, node, selector, clicks) {
  await page.run(inPage.reveal, node.id);
  await sleep(250);
  await clickSelector(page, selector, { root: node.id, clicks });
}

const KEYS = { Enter: 13, Escape: 27, Delete: 46, Backspace: 8, Tab: 9, ArrowDown: 40, ArrowUp: 38 };
const MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8, mod: process.platform === "darwin" ? 4 : 2 };

async function pressKey(page, key, modifiers = []) {
  const flags = modifiers.reduce((sum, name) => {
    assert.ok(MODIFIERS[name], `unknown modifier ${name}`);
    return sum + MODIFIERS[name];
  }, 0);
  const code = KEYS[key] || key.toUpperCase().charCodeAt(0);
  const event = { key, code: KEYS[key] ? key : `Key${key.toUpperCase()}`, windowsVirtualKeyCode: code, modifiers: flags };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

/** What the queue files contain: opened from a copy, so the running queue is not touched. */
function storedQueues(run) {
  const { Journal } = require(path.join(ROOT, "lib", "journal.js"));
  const codec = require(path.join(ROOT, "lib", "codec.js"));
  const base = path.join(run.userDir, "msg-queue");
  if (!fs.existsSync(base)) {
    return [];
  }
  return fs.readdirSync(base).map((name) => {
    const source = path.join(base, name);
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), "mq-verify-"));
    try {
      const files = fs.readdirSync(source);
      for (const file of files.filter((entry) => entry.endsWith(".mqj"))) {
        fs.copyFileSync(path.join(source, file), path.join(copy, file));
      }
      const owner = files.includes("queue.json") ? JSON.parse(fs.readFileSync(path.join(source, "queue.json"), "utf8")) : {};
      const journal = new Journal(copy, { syncDelay: 0 });
      const report = journal.open();
      const payloads = [];
      for (let record = journal.read(); record !== null && payloads.length < 20; record = journal.read()) {
        payloads.push(codec.decode(record.payload, record.codec).payload);
      }
      journal.close();
      return { id: owner.id, name: owner.name, queued: report.messages, remaining: report.remaining, payloads, files, directory: path.relative(ROOT, source) };
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  });
}

function git(...args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

/** Read-only. Returns the lines of the report and whether all checks passed. */
async function doctor(run) {
  const lines = [];
  let healthy = true;
  const check = async (name, test) => {
    try {
      lines.push(`ok    ${name}: ${await test()}`);
    } catch (err) {
      healthy = false;
      lines.push(`FAIL  ${name}: ${err.message}`);
    }
  };
  const base = `http://127.0.0.1:${run.port}`;
  await check("Node-RED process", () => {
    assert.ok(isOurs(run.nodeRedProcess), `process ${run.nodeRedProcess?.pid} is gone or not ours`);
    return `pid ${run.nodeRedProcess.pid}, Node-RED ${run.nodeRed.version}, Node.js ${process.versions.node}`;
  });
  await check("port belongs to this run", async () => {
    assert.ok((await (await fetch(`${base}/`)).text()).includes(`msg-queue verify ${run.id}`), "another Node-RED answers on this port");
    return base;
  });
  await check("package", async () => {
    const sets = (await (await fetch(`${base}/nodes`, { headers: { accept: "application/json" } })).json()).filter((set) => set.module === PACKAGE.name);
    assert.deepEqual(sets.flatMap((set) => set.types).sort(), ["msg-queue", "msg-queue control"]);
    assert.ok(sets.every((set) => set.enabled && !set.err), JSON.stringify(sets));
    return `${PACKAGE.name} ${sets[0].version} from ${run.source}`;
  });
  await check("code is current", () => {
    if (run.source !== ROOT) {
      return "not applicable, installed from an archive";
    }
    const newer = ["lib", "nodes"].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((file) => path.join(dir, file))).filter((file) => fs.statSync(path.join(ROOT, file)).mtimeMs > run.startedAt);
    assert.ok(newer.length === 0, `changed since Node-RED started, run restart: ${newer.join(", ")}`);
    return `${git("rev-parse", "--short", "HEAD")}${git("status", "--porcelain", "--", "lib", "nodes") ? " with local changes in lib or nodes" : ""}`;
  });
  await check("editor", async () => {
    assert.ok(isOurs(run.chromeProcess), `Chrome process ${run.chromeProcess?.pid} is gone or not ours`);
    return withPage(run, async (page) => {
      const state = await page.run(() => ({ url: location.href, tray: document.querySelectorAll(".red-ui-tray").length, dirty: RED.nodes.dirty(), language: RED.i18n.lang() }));
      assert.ok(state.url.startsWith(base), `the page shows ${state.url}`);
      const notes = await page.run(inPage.notifications);
      assert.ok(notes.length === 0, `open notification: ${notes.join(" / ")}`);
      return `loaded, language ${state.language}, ${state.tray ? "a dialog is open" : "no dialog open"}, ${state.dirty ? "changes not deployed" : "deployed"}`;
    });
  });
  return { text: lines.join("\n"), healthy };
}

// --- Commands -------------------------------------------------------------

const withEditor = (run, use) => withPage(run, use);

const COMMANDS = {
  async doctor(run) {
    const { text, healthy } = await doctor(run);
    if (!healthy) {
      process.exitCode = 1;
    }
    return text;
  },
  nodes: (run, [filter = ""]) =>
    withEditor(run, async (page) => {
      const list = (await page.run(inPage.nodes, QUEUE_TYPES)).map((node) => `${node.id}  ${node.type}  "${node.label}"  on "${node.tab}"${node.status ? `  status "${node.status}"` : ""}${node.valid ? "" : "  INVALID"}${node.changed ? "  not deployed" : ""}`);
      return list.filter((line) => line.includes(filter)).join("\n");
    }),
  press: (run, [name, times = "1"]) =>
    withEditor(run, async (page) => {
      const node = await findNode(page, name);
      assert.equal(node.type, "inject", `${node.label} is a ${node.type} node without a button`);
      for (let i = 0; i < Number(times); i += 1) {
        await onNode(page, node, ".red-ui-flow-node-button-button");
        await sleep(100);
      }
      await sleep(400);
      return `pressed "${node.label}" ${times} time(s)`;
    }),
  wait: (run, [name, expected]) =>
    withEditor(run, async (page) => {
      const node = await findNode(page, name);
      assert.ok(expected !== undefined, "name the status text to wait for");
      let last;
      await until("status", async () => (last = await page.run(inPage.drawnStatus, node.id)) === expected).catch(() => {
        throw new Error(`"${node.label}" shows "${last}", expected "${expected}"`);
      });
      return `"${node.label}" shows "${last}"`;
    }),
  debug: (run, [action]) =>
    withEditor(run, async (page) => {
      if (action === "clear") {
        await clickSelector(page, "#red-ui-sidebar-debug-clear");
      }
      await sleep(200);
      return (await page.run(inPage.debug)).join("\n") || "(the debug sidebar is empty)";
    }),
  stored: (run, [filter = ""]) => storedQueues(run).map((queue) => JSON.stringify(queue)).filter((line) => line.includes(filter)).join("\n") || "(no queue directory matches)",
  log: (run, [filter = ""]) => readLog(run).split("\n").filter((line) => line.includes(filter)).slice(-60).join("\n"),
  open: (run, [name]) =>
    withEditor(run, async (page) => {
      const node = await findNode(page, name);
      await onNode(page, node, ".red-ui-flow-node", 2);
      await until("the dialog", () => page.run(inPage.dialog));
      await sleep(600);
      return page.run(inPage.dialog);
    }),
  dialog: (run) => withEditor(run, async (page) => (await page.run(inPage.dialog)) || "(no dialog is open)"),
  set: (run, [selector, value]) =>
    withEditor(run, async (page) => {
      assert.ok(selector && value !== undefined, "set <selector> <value>");
      const isSelect = await page.run((sel, text) => {
        const element = document.querySelector(sel);
        if (!element || element.tagName !== "SELECT") {
          return false;
        }
        const option = [...element.options].find((entry) => entry.text === text || entry.value === text);
        if (!option) {
          throw new Error(`no option "${text}", there are: ${[...element.options].map((entry) => entry.text).join(", ")}`);
        }
        // The list of a native select is drawn by the system, outside the page.
        element.focus();
        element.value = option.value;
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }, selector, value);
      if (!isSelect) {
        await clickSelector(page, selector, { clicks: 3 });
        await pressKey(page, "Backspace");
        await page.send("Input.insertText", { text: value });
        await page.run(() => $(document.activeElement).trigger("keyup").trigger("change"));
      }
      await sleep(200);
      return page.run(inPage.dialog);
    }),
  close: (run, [how]) =>
    withEditor(run, async (page) => {
      const button = { done: "#node-dialog-ok", cancel: "#node-dialog-cancel", delete: "#node-dialog-delete" }[how];
      assert.ok(button, "close done|cancel|delete");
      await clickSelector(page, button);
      await until("the dialog to close", () => page.run(() => document.querySelectorAll(".red-ui-tray").length === 0));
      return `dialog closed with ${how}`;
    }),
  add: (run, [type, x, y]) =>
    withEditor(run, async (page) => {
      const before = await page.run(() => RED.nodes.createExportableNodeSet(RED.nodes.filterNodes({})).map((node) => node.id));
      const from = await until(`${type} in the palette`, () => page.run(inPage.point, `.red-ui-palette-node[data-palette-type="${type}"]`, null));
      await sleep(300);
      const start = await page.run(inPage.point, `.red-ui-palette-node[data-palette-type="${type}"]`, null);
      const chart = await page.run(() => {
        const box = document.getElementById("red-ui-workspace-chart").getBoundingClientRect();
        return { x: box.x, y: box.y };
      });
      assert.ok(from && Number.isFinite(Number(x)) && Number.isFinite(Number(y)), "add <type> <x> <y>");
      const to = { x: chart.x + Number(x), y: chart.y + Number(y) };
      await page.mouse("mouseMoved", start, { button: "none", buttons: 0 });
      await page.mouse("mousePressed", start);
      for (let step = 1; step <= 10; step += 1) {
        await page.mouse("mouseMoved", { x: start.x + ((to.x - start.x) * step) / 10, y: start.y + ((to.y - start.y) * step) / 10 });
        await sleep(20);
      }
      await page.mouse("mouseReleased", to);
      await sleep(500);
      const added = (await page.run(inPage.nodes, [type])).filter((node) => !before.includes(node.id));
      assert.equal(added.length, 1, `no ${type} node arrived on the canvas`);
      return `added ${added[0].id}  ${type}  on "${added[0].tab}"${added[0].valid ? "" : "  INVALID"}`;
    }),
  select: (run, [name]) =>
    withEditor(run, async (page) => {
      const node = await findNode(page, name);
      await onNode(page, node, ".red-ui-flow-node");
      await sleep(600); // a second click within this time would be a double click
      return `selected ${node.id}  "${node.label}"`;
    }),
  show: (run, [wanted]) =>
    withEditor(run, async (page) => {
      const tabs = await page.run(inPage.tabs);
      const tab = tabs.find((entry) => entry.id === wanted || entry.label === wanted);
      assert.ok(tab, `no tab "${wanted}", there are: ${tabs.map((entry) => `${entry.id} "${entry.label}"`).join(", ")}`);
      await clickSelector(page, `#red-ui-tab-${tab.id}`);
      await until("the tab", () => page.run((id) => RED.workspaces.active() === id, tab.id));
      return `showing "${tab.label}"`;
    }),
  deploy: (run) =>
    withEditor(run, async (page) => {
      if (!(await page.run(() => RED.nodes.dirty()))) {
        return "nothing to deploy";
      }
      const before = flowStarts(run);
      await clickSelector(page, "#red-ui-header-button-deploy");
      let question = null;
      await until("the deploy", async () => {
        if (await page.run(() => !RED.nodes.dirty())) {
          return flowStarts(run) > before;
        }
        question = await page.run(() => {
          const open = [...document.querySelectorAll(".red-ui-notification")].find((entry) => entry.getClientRects().length > 0 && entry.querySelector("button"));
          return open ? open.innerText.trim() : null;
        });
        return question;
      });
      await sleep(500);
      return question ? `NOT deployed, the editor asks:\n${question}` : "deployed";
    }),
  async restart(run, [how]) {
    assert.ok(how === undefined || how === "kill", "restart [kill]");
    await endProcess(run.nodeRedProcess, how === "kill" ? "SIGKILL" : "SIGINT");
    const mark = readLog(run).length;
    await startNodeRed(run);
    await withPage(run, (page) => loadEditor(run, page));
    return `restarted after ${how === "kill" ? "SIGKILL" : "SIGINT"}:\n${readLog(run).slice(mark).split("\n").filter((line) => line.includes("[msg-queue")).join("\n")}`;
  },
  click: (run, [selector, text]) =>
    withEditor(run, async (page) => {
      await clickSelector(page, selector, { text });
      await sleep(300);
      return `clicked ${selector}${text ? ` "${text}"` : ""}`;
    }),
  key: (run, [key, ...modifiers]) =>
    withEditor(run, async (page) => {
      await pressKey(page, key, modifiers);
      await sleep(300);
      return `pressed ${[...modifiers, key].join("+")}`;
    }),
  text: (run, [selector]) =>
    withEditor(run, (page) => page.run((sel) => [...document.querySelectorAll(sel)].filter((entry) => entry.getClientRects().length > 0).map((entry) => (entry.innerText || entry.textContent).trim()).join("\n---\n") || "(nothing visible matches)", selector)),
  eval: (run, [expression]) => withEditor(run, async (page) => JSON.stringify(await page.run(expression), null, 2)),
  shot: (run, [name]) =>
    withEditor(run, async (page) => {
      assert.ok(name && /^[\w.-]+$/.test(name), "shot <name>: letters, digits, '.', '_' and '-'");
      const { data } = await page.send("Page.captureScreenshot", { format: "png" });
      const file = path.join(run.evidence, `${name}.png`);
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      return file;
    }),
  note: (run, words) => `# ${words.join(" ")}`,
};

function takeOption(args, name, hasValue) {
  const index = args.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  const [, value] = args.splice(index, hasValue ? 2 : 1);
  assert.ok(!hasValue || value !== undefined, `${name} needs a value`);
  return hasValue ? value : true;
}

function record(run, args, output) {
  fs.mkdirSync(run.evidence, { recursive: true });
  fs.appendFileSync(path.join(run.evidence, "transcript.log"), `${new Date().toISOString()} $ ${args.map((arg) => (/^[\w./#-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(" ")}\n${output}\n\n`);
}

async function main() {
  const args = process.argv.slice(2);
  const runId = takeOption(args, "--run", true);
  const [command, ...rest] = args;
  if (command === "launch") {
    const options = { tarball: takeOption(rest, "--tarball", true), lang: takeOption(rest, "--lang", true), examplesOnly: takeOption(rest, "--examples-only", false) };
    assert.deepEqual(rest, [], `unknown arguments: ${rest.join(" ")}`);
    const run = await launch(options);
    const { text, healthy } = await doctor(run);
    const output = `run ${run.id}\nevidence ${run.evidence}\n${text}`;
    record(run, args, output);
    console.log(output);
    process.exitCode = healthy ? 0 : 1;
    return;
  }
  if (command === "runs") {
    console.log(listRuns().map((id) => `${id}  ${isOurs(loadRun(id).nodeRedProcess) ? "running" : "dead"}  http://127.0.0.1:${loadRun(id).port}`).join("\n") || "(no active runs)");
    return;
  }
  if (command !== "stop" && !Object.hasOwn(COMMANDS, command || "")) {
    console.log(USAGE);
    process.exitCode = command === undefined ? 0 : 2;
    return;
  }
  const run = loadRun(runId);
  let output;
  try {
    if (command === "stop") {
      await stop(run);
      output = `stopped run ${run.id}\nevidence kept in ${run.evidence}: ${fs.readdirSync(run.evidence).join(", ")}`;
    } else {
      output = await COMMANDS[command](run, rest);
    }
  } catch (err) {
    record(run, args, `FAILED: ${err.message}`);
    throw err;
  }
  record(run, args, output);
  console.log(output);
}

main().catch((err) => {
  console.error(`mq-verify: ${err.message}`);
  process.exitCode = 1;
});
