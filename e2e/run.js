"use strict";

/*
 * End-to-end test against a real Node-RED.
 *
 * The package is packed with `npm pack`, installed from that tarball into a
 * temporary Node-RED user directory and driven over HTTP. Node-RED runs as a
 * separate process, so restarts and crashes are real: the process is stopped
 * with SIGINT or killed with SIGKILL.
 *
 * Node-RED is taken from NODE_RED_DIR, from node_modules/node-red of this
 * repository (for example after `npm install --no-save node-red`), or from
 * the global npm directory.
 *
 * Run with: npm run test:e2e
 */

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { locateNodeRed, ROOT, NPM_OPTIONS, NOT_FOUND } = require("./node-red");
const { queueDirectory } = require("../nodes/msg-queue");
const { exerciseImportedFlows } = require("./regressions");

const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const QUEUE_ID = "e2e0000000000001";
const TAB_ID = "e2e00000000000aa";
const SUBFLOW_ID = "e2e00000000005f0";
const SUBFLOW_QUEUE_ID = "e2e00000000005q1";
const SUBFLOW_INSTANCES = { a: "e2e00000000005a0", b: "e2e00000000005b0" };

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

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(description, check, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await check();
      if (last) {
        return last;
      }
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}; last result: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
    }
    await sleep(40);
  }
}

function fn(id, name, outputs, func, wires, y) {
  return { id, type: "function", z: TAB_ID, name, func, outputs, timeout: 0, noerr: 0, initialize: "", finalize: "", libs: [], x: 420, y, wires };
}

function httpIn(id, method, url, target, y) {
  return { id, type: "http in", z: TAB_ID, name: "", url, method, upload: false, swaggerDoc: "", x: 160, y, wires: [target] };
}

const RECORD = 'global.get("fs").appendFileSync(global.get("e2eLog"), JSON.stringify(entry) + "\\n");';

/**
 * The flow under test. All results are appended to a log file, which
 * survives a killed Node-RED, unlike context data.
 */
function buildFlows({ withQueue = true, tabDisabled = false } = {}) {
  const flows = [
    { id: TAB_ID, type: "tab", label: "e2e", disabled: tabDisabled, info: "" },
    { id: "e2e00000000000r1", type: "http response", z: TAB_ID, name: "", statusCode: "", headers: {}, x: 700, y: 400, wires: [] },

    httpIn("e2e00000000000i1", "post", "/e2e/in", ["e2e00000000000f1"], 80),
    fn(
      "e2e00000000000f1",
      "build messages",
      2,
      [
        "const body = msg.payload || {};",
        "const from = body.from === undefined ? body.value : body.from;",
        "const to = body.to === undefined ? body.value : body.to;",
        "for (let i = from; i <= to; i += 1) {",
        '  const out = { payload: i, topic: "e2e" };',
        '  if (body.kind === "rich") {',
        '    out.buffer = Buffer.from("bytes-" + i);',
        "    out.when = new Date(1700000000000 + i);",
        "    out.lookup = new Map([[\"n\", i]]);",
        "    out.big = BigInt(i) * 1000000000000n;",
        "    out.nothing = undefined;",
        "  }",
        "  node.send([out, null]);",
        "}",
        "msg.payload = { ok: true };",
        "return [null, msg];",
      ].join("\n"),
      [withQueue ? [QUEUE_ID] : [], ["e2e00000000000r1"]],
      80
    ),

    // An HTTP request wired straight into the queue: msg.req and msg.res cannot be stored.
    httpIn("e2e00000000000i2", "post", "/e2e/raw", withQueue ? [QUEUE_ID, "e2e00000000000r1"] : ["e2e00000000000r1"], 140),

    fn(
      "e2e00000000000f3",
      "record output",
      0,
      [
        "const entry = {",
        '  t: "out",',
        "  payload: msg.payload,",
        "  topic: msg.topic,",
        "  id: msg._msgid,",
        "  hasReq: msg.req !== undefined && typeof msg.req.get === \"function\",",
        "  hasRes: msg.res !== undefined,",
        "  buffer: Buffer.isBuffer(msg.buffer) ? msg.buffer.toString() : null,",
        "  when: msg.when instanceof Date ? msg.when.getTime() : null,",
        // The function node has its own Map constructor, so instanceof does not apply here.
        '  lookup: Object.prototype.toString.call(msg.lookup) === "[object Map]" ? msg.lookup.get("n") : null,',
        '  big: typeof msg.big === "bigint" ? String(msg.big) : null,',
        '  nothing: "nothing" in msg && msg.nothing === undefined,',
        "};",
        RECORD,
        "return null;",
      ].join("\n"),
      [],
      200
    ),

    httpIn("e2e00000000000i3", "post", "/e2e/control", ["e2e00000000000f4"], 260),
    fn(
      "e2e00000000000f4",
      "build command",
      3,
      [
        "const body = msg.payload || {};",
        "const command = body.reset ? { reset: true } : { payload: body.count };",
        "const commands = body.repeat ? Array.from({length: body.repeat}, () => ({ ...command })) : command;",
        "msg.payload = { ok: true };",
        'return body.via === "second" ? [null, commands, msg] : [commands, null, msg];',
      ].join("\n"),
      [["e2e00000000000c1"], ["e2e00000000000c2"], ["e2e00000000000r1"]],
      260
    ),
    { id: "e2e00000000000c1", type: "msg-queue control", z: TAB_ID, name: "first control", queue: QUEUE_ID, x: 700, y: 240, wires: [] },
    { id: "e2e00000000000c2", type: "msg-queue control", z: TAB_ID, name: "second control", queue: QUEUE_ID, x: 700, y: 280, wires: [] },

    { id: "e2e00000000000s1", type: "status", z: TAB_ID, name: "", scope: withQueue ? [QUEUE_ID] : null, x: 160, y: 460, wires: [["e2e00000000000f5"]] },
    fn("e2e00000000000f5", "record status", 0, ['const entry = { t: "status", text: msg.status.text, fill: msg.status.fill };', RECORD, "return null;"].join("\n"), [], 460),
    { id: "e2e00000000000e1", type: "catch", z: TAB_ID, name: "", scope: null, uncaught: false, x: 160, y: 520, wires: [["e2e00000000000f6"]] },
    fn("e2e00000000000f6", "record error", 0, ['const entry = { t: "error", message: msg.error.message, source: msg.error.source.type };', RECORD, "return null;"].join("\n"), [], 520),
  ];
  // A subflow with its own queue and control node, used twice. Every
  // instance must get a queue of its own.
  flows.push(
    {
      id: SUBFLOW_ID,
      type: "subflow",
      name: "queued",
      info: "",
      category: "",
      in: [{ x: 60, y: 80, wires: [{ id: "e2e00000000005r1" }] }],
      out: [{ x: 640, y: 60, wires: [{ id: SUBFLOW_QUEUE_ID, port: 0 }] }],
      env: [],
      meta: {},
      color: "#DDAA99",
    },
    {
      id: "e2e00000000005r1",
      type: "function",
      z: SUBFLOW_ID,
      name: "data or command",
      func: 'return msg.topic === "control" ? [null, msg] : [msg, null];',
      outputs: 2,
      timeout: 0,
      noerr: 0,
      initialize: "",
      finalize: "",
      libs: [],
      x: 220,
      y: 80,
      wires: [[SUBFLOW_QUEUE_ID], ["e2e00000000005c1"]],
    },
    { id: SUBFLOW_QUEUE_ID, type: "msg-queue", z: SUBFLOW_ID, name: "", x: 440, y: 60, wires: [[]] },
    { id: "e2e00000000005c1", type: "msg-queue control", z: SUBFLOW_ID, name: "", queue: SUBFLOW_QUEUE_ID, x: 450, y: 120, wires: [] },
    { id: "e2e00000000005k1", type: "complete", z: SUBFLOW_ID, scope: [SUBFLOW_QUEUE_ID], wires: [["e2e00000000005k2"]] },
    { ...fn("e2e00000000005k2", "record subflow completion", 0,
      ['const entry = { t: "sub-complete", payload: msg.payload };', RECORD, "return null;"].join("\n"), [], 180), z: SUBFLOW_ID },
    httpIn("e2e00000000005i1", "post", "/e2e/sub", ["e2e00000000005f1"], 660),
    fn(
      "e2e00000000005f1",
      "to instance",
      3,
      [
        "const body = msg.payload || {};",
        'const out = body.count !== undefined ? { topic: "control", payload: body.count } : { topic: "data", payload: body.value };',
        "msg.payload = { ok: true };",
        'return body.instance === "b" ? [null, out, msg] : [out, null, msg];',
      ].join("\n"),
      [[SUBFLOW_INSTANCES.a], [SUBFLOW_INSTANCES.b], ["e2e00000000000r1"]],
      660
    ),
    { id: SUBFLOW_INSTANCES.a, type: `subflow:${SUBFLOW_ID}`, z: TAB_ID, name: "instance a", x: 640, y: 640, wires: [["e2e00000000005f2"]] },
    { id: SUBFLOW_INSTANCES.b, type: `subflow:${SUBFLOW_ID}`, z: TAB_ID, name: "instance b", x: 640, y: 700, wires: [["e2e00000000005f3"]] },
    fn("e2e00000000005f2", "record a", 0, ['const entry = { t: "sub", instance: "a", payload: msg.payload };', RECORD, "return null;"].join("\n"), [], 640),
    fn("e2e00000000005f3", "record b", 0, ['const entry = { t: "sub", instance: "b", payload: msg.payload };', RECORD, "return null;"].join("\n"), [], 700)
  );
  if (withQueue) {
    flows.push(
      { id: QUEUE_ID, type: "msg-queue", z: TAB_ID, name: "queue under test", x: 700, y: 100, wires: [["e2e00000000000f3"]] },
      { id: "e2e00000000000k1", type: "complete", z: TAB_ID, name: "", scope: [QUEUE_ID], uncaught: false, x: 160, y: 580, wires: [["e2e00000000000f7"]] },
      fn("e2e00000000000f7", "record completion", 0, ['const entry = { t: "complete", payload: msg.payload, id: msg._msgid };', RECORD, "return null;"].join("\n"), [], 580)
    );
  }
  return flows;
}

class NodeRed {
  constructor(nodeRed, userDir, port) {
    this.nodeRed = nodeRed;
    this.userDir = userDir;
    this.port = port;
    this.base = `http://127.0.0.1:${port}`;
    this.logFile = path.join(userDir, "e2e-events.log");
    this.queueDir = queueDirectory({ userDir }, QUEUE_ID);
    this.child = null;
    this.output = "";
    this.allOutput = "";
    this.mark = 0;
  }

  async start(...options) {
    assert.equal(this.child, null, "Node-RED is already running");
    this.output = "";
    const env = { ...process.env, NO_UPDATE_NOTIFIER: "1" };
    delete env.NODE_RED_HOME;
    const child = spawn(process.execPath, [this.nodeRed.entry, "--userDir", this.userDir, "--settings", path.join(this.userDir, "settings.js"), ...options], {
      cwd: this.userDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk) => {
      this.output += chunk;
      this.allOutput += chunk;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    this.exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.child = null;
        resolve({ code, signal });
      });
    });
    this.child = child;
    await waitFor(
      "Node-RED to start its flows",
      () => {
        if (this.child === null) {
          throw new Error(`Node-RED exited during start:\n${this.output}`);
        }
        return /Started flows/.test(this.output);
      },
      60000
    );
  }

  /** Clean shutdown, as on `systemctl stop` or Ctrl+C. */
  async stop() {
    this.child.kill("SIGINT");
    const result = await this.exited;
    assert.match(this.output, /Stopped flows/, "Node-RED stopped its flows before exiting");
    return result;
  }

  /** The process dies without any chance to clean up. */
  async kill() {
    this.child.kill("SIGKILL");
    await this.exited;
  }

  async post(url, body) {
    const response = await fetch(this.base + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, 200, `POST ${url} -> ${response.status} ${text}`);
    return text;
  }

  store(from, to = from, kind) {
    return this.post("/e2e/in", { from, to, kind });
  }

  release(count, via) {
    return this.post("/e2e/control", { count, via });
  }

  async deploy(flows) {
    const startsBefore = this.startCount();
    const response = await fetch(`${this.base}/flows`, {
      method: "POST",
      headers: { "content-type": "application/json", "Node-RED-Deployment-Type": "full" },
      body: JSON.stringify(flows),
    });
    assert.ok(response.status === 204 || response.status === 200, `deploy -> ${response.status} ${await response.text()}`);
    // Node-RED answers once the old flows have stopped. The new ones, and
    // with them the HTTP endpoints of this test, start a moment later.
    await waitFor("the deployed flows to start", () => this.startCount() > startsBefore);
  }

  startCount() {
    return (this.allOutput.match(/Started flows/g) || []).length;
  }

  /** Everything recorded since the last call to forget(). */
  events(type) {
    if (!fs.existsSync(this.logFile)) {
      return [];
    }
    return fs
      .readFileSync(this.logFile, "utf8")
      .slice(this.mark)
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line))
      .filter((entry) => type === undefined || entry.t === type);
  }

  forget() {
    this.mark = fs.existsSync(this.logFile) ? fs.statSync(this.logFile).size : 0;
  }

  /** Bytes recorded since the last call to forget(); cheap to poll. */
  recordedBytes() {
    return fs.existsSync(this.logFile) ? fs.statSync(this.logFile).size - this.mark : 0;
  }

  outputs() {
    return this.events("out").map((entry) => entry.payload);
  }

  status() {
    const all = this.events("status");
    return all.length > 0 ? all[all.length - 1].text : null;
  }

  waitForOutputs(expected, timeout) {
    return waitFor(`outputs ${JSON.stringify(expected).slice(0, 80)}`, () => {
      const actual = this.outputs();
      if (actual.length > expected.length) {
        assert.deepEqual(actual, expected);
      }
      return actual.length === expected.length && JSON.stringify(actual) === JSON.stringify(expected);
    }, timeout);
  }

  async expectStatus(text, timeout) {
    try {
      await waitFor(`status ${JSON.stringify(text)}`, () => this.status() === text, timeout);
    } catch (err) {
      throw new Error(`${err.message}; current status: ${JSON.stringify(this.status())}`);
    }
  }

  /** Nothing more must arrive: give stray messages time to show up. */
  async expectOutputsStay(expected) {
    await sleep(400);
    assert.deepEqual(this.outputs(), expected);
  }
}

function range(from, to) {
  const out = [];
  for (let i = from; i <= to; i += 1) {
    out.push(i);
  }
  return out;
}

const nodeRedInstall = locateNodeRed();
if (nodeRedInstall === null) {
  console.error(NOT_FOUND);
  process.exit(1);
}

test(`msg-queue in Node-RED ${nodeRedInstall.version} on Node.js ${process.versions.node}`, { timeout: 600000 }, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "msg-queue-e2e-"));
  const userDir = path.join(work, "userdir");
  fs.mkdirSync(userDir);
  let red = null;
  t.after(async () => {
    if (red !== null && red.child !== null) {
      await red.kill();
    }
    if (process.env.E2E_KEEP) {
      console.log(`kept: ${work}`);
    } else {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  // The artefact that would be published, installed the way a user installs it.
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", work], { ...NPM_OPTIONS, cwd: ROOT }));
  t.diagnostic(`npm tarball: ${packed[0].filename} (SHA-1 ${packed[0].shasum})`);
  const tarball = path.join(work, packed[0].filename);
  fs.writeFileSync(path.join(userDir, "package.json"), JSON.stringify({ name: "msg-queue-e2e-userdir", version: "0.0.0", private: true }));
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--no-update-notifier", "--offline", tarball], { ...NPM_OPTIONS, cwd: userDir });

  const port = await freePort();
  red = new NodeRed(nodeRedInstall, userDir, port);
  const writeSettings = (extra = "") => {
    fs.writeFileSync(
      path.join(userDir, "settings.js"),
      `module.exports = {
  uiPort: ${port},
  uiHost: "127.0.0.1",
  flowFile: "flows.json",
  credentialSecret: false,
  lang: "en-US",
  logging: { console: { level: "info", metrics: false, audit: false } },
  telemetry: { enabled: false, updateNotification: false },
  editorTheme: { tours: false, projects: { enabled: false } },
  functionGlobalContext: { fs: require("fs"), e2eLog: ${JSON.stringify(red.logFile)} },
${extra}};
`
    );
  };
  writeSettings();
  fs.writeFileSync(path.join(userDir, "flows.json"), JSON.stringify(buildFlows()));
  await red.start();

  // Runs one scenario. A failure is reported together with what Node-RED
  // logged last, which is usually what explains it.
  const scenario = (name, run) =>
    t.test(name, async (st) => {
      try {
        await run(st);
      } catch (err) {
        const tail = red.allOutput.split("\n").slice(-25).join("\n");
        err.message = `${err.message}\n--- last output of Node-RED ---\n${tail}`;
        throw err;
      }
    });

  await scenario("the installed package registers both node types without errors", async () => {
    const response = await fetch(`${red.base}/nodes`, { headers: { accept: "application/json" } });
    const sets = (await response.json()).filter((set) => set.module === PACKAGE.name);
    assert.deepEqual(sets.map((set) => set.types).flat().sort(), ["msg-queue", "msg-queue control"]);
    for (const set of sets) {
      assert.equal(set.enabled, true);
      assert.equal(set.err, undefined, JSON.stringify(set.err));
      assert.equal(set.version, PACKAGE.version);
    }
    assert.doesNotMatch(red.output, /\[error\]|\[warn\].*msg-queue/i);
    const html = await (await fetch(`${red.base}/nodes`, { headers: { accept: "text/html" } })).text();
    assert.ok(html.includes('data-template-name="msg-queue"'));
    assert.ok(html.includes('data-template-name="msg-queue control"'));
    const wording = { "en-US": "__queued__ queued", de: "__queued__ gespeichert" };
    for (const language of Object.keys(wording)) {
      const catalogs = await (await fetch(`${red.base}/nodes/messages?lng=${language}`)).json();
      const queueCatalog = Object.values(catalogs).find((entry) => entry && entry["msg-queue"]);
      assert.ok(queueCatalog, `message catalog for ${language}`);
      assert.equal(queueCatalog["msg-queue"].status.holding, wording[language]);
    }
    const germanHelp = await (await fetch(`${red.base}/nodes`, { headers: { accept: "text/html", "accept-language": "de" } })).text();
    assert.ok(germanHelp.includes("Speichert eingehende Nachrichten"), "German help text is served");
  });

  await scenario("messages are stored until a control node releases a number of them", async () => {
    await red.store(1, 5);
    await red.expectStatus("5 queued");
    assert.deepEqual(red.outputs(), []);
    // A stored message is reported as complete once it has been flushed to
    // disk, which happens a moment after it was written.
    await waitFor("five completions", () => red.events("complete").length === 5);
    assert.deepEqual(
      red.events("complete").map((entry) => entry.payload),
      range(1, 5)
    );

    await red.release(3);
    await red.waitForOutputs([1, 2, 3]);
    await red.expectStatus("2 queued");
    await red.expectOutputsStay([1, 2, 3]);
  });

  await scenario("stored messages survive a killed Node-RED process", async () => {
    await red.kill();
    red.forget();
    await red.start();
    assert.match(red.output, /restored from disk: 2 queued message\(s\), 0 still to release/);
    await red.expectStatus("2 queued");
    await red.expectOutputsStay([]);

    // More requested than stored: the rest is passed straight through.
    await red.release(10);
    await red.waitForOutputs([4, 5]);
    await red.expectStatus("passing next 8");
    await red.store(6, 7);
    await red.waitForOutputs([4, 5, 6, 7]);
    await red.expectStatus("passing next 6");
  });

  await scenario("the remaining count survives a clean restart", async () => {
    await red.stop();
    red.forget();
    await red.start();
    assert.match(red.output, /restored from disk: 0 queued message\(s\), 6 still to release/);
    await red.expectStatus("passing next 6");
    await red.store(8, 14);
    await red.waitForOutputs(range(8, 13));
    await red.expectStatus("1 queued");
    await red.expectOutputsStay(range(8, 13));
  });

  await scenario("a second control node drives the same queue and the last command applies", async () => {
    red.forget();
    await red.store(15, 18);
    await red.expectStatus("5 queued");
    await red.release(1, "second");
    await red.waitForOutputs([14]);
    await red.release(50, "first");
    await red.waitForOutputs(range(14, 18));
    await red.release(0, "second");
    await red.expectStatus("0 queued");
    await red.store(19);
    await red.expectStatus("1 queued");
    await red.expectOutputsStay(range(14, 18));
  });

  await scenario("a deploy keeps the stored messages", async () => {
    red.forget();
    await red.deploy(buildFlows());
    await red.expectStatus("1 queued");
    await red.release(1);
    await red.waitForOutputs([19]);
  });

  await scenario("a second Node-RED on the same user directory leaves the queues alone", async () => {
    red.forget();
    await red.store(1, 3);
    await red.expectStatus("3 queued");
    const otherPort = await freePort();
    const second = new NodeRed(nodeRedInstall, userDir, otherPort);
    try {
      await second.start("--port", String(otherPort));
      assert.match(second.output, new RegExp(`in use by another process \\(process ID ${red.child.pid}\\)`));
      assert.doesNotMatch(second.output, /restored from disk/);
      // Both processes run the same flow and record into the same file.
      red.forget();
      await second.store(99);
      const [error] = await waitFor("the rejected message", () => red.events("error").length > 0 && red.events("error"));
      assert.match(error.message, /in use by another process/);
      await red.release(2);
      await red.waitForOutputs([1, 2]);

      // The second one takes over as soon as the first one is gone, even
      // if that did not close anything.
      await red.kill();
      red.forget();
      await waitFor("the second Node-RED to open the queue", () => /restored from disk: 1 queued/.test(second.output));
      await second.release(1);
      await red.waitForOutputs([3]);
      await second.stop();
    } finally {
      if (second.child !== null) {
        await second.kill();
      }
    }
    red.forget();
    await red.start();
    assert.doesNotMatch(red.output, /in use by another process|unreadable/);
    await red.expectStatus("0 queued");
  });

  await scenario("an invalid count is rejected and reaches a catch node", async () => {
    red.forget();
    await red.store(20);
    await red.post("/e2e/control", { count: "five" });
    await red.post("/e2e/control", { count: -1 });
    await red.post("/e2e/control", { count: 1.5 });
    const errors = await waitFor("three errors", () => (red.events("error").length === 3 ? red.events("error") : false));
    for (const error of errors) {
      assert.equal(error.source, "msg-queue control");
      assert.match(error.message, /whole number of 0 or more/);
    }
    await red.expectOutputsStay([]);
    await red.release("1");
    await red.waitForOutputs([20]);
  });

  await scenario("Buffers, Dates, Maps and BigInts come back from disk after a restart", async () => {
    red.forget();
    await red.store(21, 22, "rich");
    await red.expectStatus("2 queued");
    const stored = await waitFor("two completions", () => (red.events("complete").length === 2 ? red.events("complete") : false));
    await red.stop();
    red.forget();
    await red.start();
    await red.release(2);
    await red.waitForOutputs([21, 22]);
    const [first, second] = red.events("out");
    assert.deepEqual(
      { buffer: first.buffer, when: first.when, lookup: first.lookup, big: first.big, nothing: first.nothing, topic: first.topic },
      { buffer: "bytes-21", when: 1700000000021, lookup: 21, big: "21000000000000", nothing: true, topic: "e2e" }
    );
    assert.equal(second.buffer, "bytes-22");
    assert.match(first.id, /^[0-9a-f]{16}$/);
    assert.equal(first.id, stored[0].id, "the message id is the one the message had when it was stored");
  });

  await scenario("an HTTP message is stored without its request and response objects", async () => {
    red.forget();
    await red.post("/e2e/raw", { order: 1 });
    await red.post("/e2e/raw", { order: 2 });
    await red.expectStatus("2 queued");
    assert.equal((red.output.match(/cannot be stored and were removed before queueing: msg\.req, msg\.res$/gm) || []).length, 1, "warned once");
    await red.release(3);
    await waitFor("two outputs", () => red.events("out").length === 2);
    for (const entry of red.events("out")) {
      assert.equal(entry.hasReq, false);
      assert.equal(entry.hasRes, false);
    }
    assert.deepEqual(red.outputs(), [{ order: 1 }, { order: 2 }]);

    // One release is left: this request is passed through untouched.
    await red.post("/e2e/raw", { order: 3 });
    await waitFor("the direct output", () => red.events("out").length === 3);
    const direct = red.events("out")[2];
    assert.equal(direct.hasReq, true);
    assert.equal(direct.hasRes, true);
  });

  await scenario("msg.reset empties the queue", async () => {
    red.forget();
    await red.store(30, 39);
    await red.expectStatus("10 queued");
    await red.post("/e2e/control", { reset: true });
    await red.expectStatus("0 queued");
    await red.release(5);
    await red.expectStatus("passing next 5");
    await red.expectOutputsStay([]);
    await red.release(0);
    await red.expectStatus("0 queued");
  });

  await scenario("fifty release commands in one burst replace the count before the next drain", async () => {
    red.forget();
    await red.store(1, 50);
    await red.expectStatus("50 queued");
    await red.post("/e2e/control", { count: 1, repeat: 50 });
    await waitFor("the first release", () => red.outputs().length > 0);
    await red.expectOutputsStay([1]);
    await red.expectStatus("49 queued");
    await red.post("/e2e/control", { reset: true });
    await red.expectStatus("0 queued");
  });

  await scenario("a large backlog is released completely and in order", async () => {
    red.forget();
    await red.store(1, 5000);
    await red.expectStatus("5000 queued");
    await red.release(5000);
    await red.waitForOutputs(range(1, 5000), 60000);
    await red.expectStatus("0 queued");
  });

  await scenario("killing Node-RED in the middle of a release never sends a message twice", async () => {
    const total = 30000;
    red.forget();
    await red.store(1, total);
    await red.expectStatus(`${total} queued`, 120000);
    // Completion reports for the stored messages may still be arriving.
    await waitFor("all completions", () => red.events("complete").length === total, 120000);
    red.forget();
    await red.release(total);
    // Roughly 2000 of the 30000 messages have been sent.
    await waitFor("the release to be under way", () => red.recordedBytes() > 400000);
    await red.kill();
    const before = red.outputs();
    assert.ok(before.length > 0 && before.length < total, `the process was killed while it was releasing (${before.length} of ${total} sent)`);
    assert.deepEqual(before, range(1, before.length), "in order up to the kill");

    await red.start();
    await waitFor("the rest of the release", () => /^0 queued|^passing next/.test(red.status() || ""), 120000);
    await sleep(500);
    const all = red.outputs();
    const seen = new Set(all);
    assert.equal(seen.size, all.length, "no message was sent twice");
    assert.deepEqual(all, all.slice().sort((a, b) => a - b), "the order is kept across the restart");
    // Messages that had left the queue but were still on their way through
    // the flow when the process died are gone, as any message in Node-RED's
    // memory would be. That is at most what was released in the last moment.
    const lost = range(1, total).filter((value) => !seen.has(value));
    assert.ok(lost.length <= 20, `lost in flight: ${lost.length}`);
    if (lost.length > 0) {
      assert.deepEqual(lost, range(lost[0], lost[0] + lost.length - 1), "the missing messages are one contiguous block at the kill");
      assert.equal(lost[0], before.length + 1);
    }
    t.diagnostic(`killed after ${before.length} outputs, ${lost.length} message(s) were in flight`);
    await red.release(0);
    await red.expectStatus("0 queued");
  });

  await scenario("disabling the flow keeps the stored messages", async () => {
    red.forget();
    await red.store(40, 42);
    await red.expectStatus("3 queued");
    await red.deploy(buildFlows({ tabDisabled: true }));
    assert.ok(fs.existsSync(red.queueDir));
    assert.doesNotMatch(red.output, /was deleted while it still held/);
    await red.deploy(buildFlows());
    await red.expectStatus("3 queued");
  });

  await scenario("deleting the queue node keeps stored messages on disk and says where", async () => {
    await red.deploy(buildFlows({ withQueue: false }));
    await waitFor("the warning", () => /This queue was deleted while it still held 3 message\(s\)/.test(red.output));
    assert.ok(red.output.includes(red.queueDir));
    assert.ok(fs.readdirSync(red.queueDir).some((name) => name.endsWith(".mqj")));
    const owner = JSON.parse(fs.readFileSync(path.join(red.queueDir, "queue.json"), "utf8"));
    assert.deepEqual(owner, { id: QUEUE_ID, name: "queue under test", flow: TAB_ID });
    assert.ok(red.allOutput.includes(`[msg-queue:queue under test] messages are stored in ${red.queueDir}`), "the log named the directory at the start");

    // A control node whose queue is gone reports it instead of failing silently.
    red.forget();
    await red.release(1);
    const errors = await waitFor("the error", () => (red.events("error").length === 1 ? red.events("error") : false));
    assert.match(errors[0].message, /does not exist or is disabled/);

    // Putting the node back (undo, or importing the flow again) restores the queue.
    await red.deploy(buildFlows());
    await red.expectStatus("3 queued");
    await red.release(3);
    await red.waitForOutputs([40, 41, 42]);
  });

  await scenario("a disabled empty queue retains its count and deleting it removes the journal", async () => {
    await red.release(2);
    await red.expectStatus("passing next 2");
    await red.deploy(buildFlows({ tabDisabled: true }));
    assert.ok(fs.existsSync(red.queueDir));
    red.forget();
    await red.deploy(buildFlows());
    await red.expectStatus("passing next 2");
    await red.deploy(buildFlows({ withQueue: false }));
    assert.equal(fs.existsSync(red.queueDir), false, "full deploy closed and removed the empty queue");
    await red.deploy(buildFlows());
    await red.expectStatus("0 queued");
  });

  await scenario("every instance of a subflow has its own queue, driven by the control node inside it", async () => {
    const sub = (body) => red.post("/e2e/sub", body);
    const subOutputs = () => red.events("sub").map((entry) => `${entry.instance}:${entry.payload}`);
    const directory = (instance) => queueDirectory({ userDir }, `${SUBFLOW_INSTANCES[instance]}-${SUBFLOW_QUEUE_ID}`);
    red.forget();
    await sub({ instance: "a", value: 1 });
    await sub({ instance: "a", value: 2 });
    await sub({ instance: "b", value: 10 });
    await waitFor("both queue directories", () => fs.existsSync(directory("a")) && fs.existsSync(directory("b")));
    await sleep(300);
    assert.deepEqual(subOutputs(), []);

    await sub({ instance: "a", count: 1 });
    await waitFor("the first message of instance a", () => subOutputs().length === 1);
    await sleep(300);
    assert.deepEqual(subOutputs(), ["a:1"], "the command reached the queue of its own instance only");

    await red.stop();
    red.forget();
    await red.start();
    await sub({ instance: "b", count: 5 });
    await waitFor("the message of instance b", () => subOutputs().length === 1);
    await sub({ instance: "a", count: 1 });
    await waitFor("the second message of instance a", () => subOutputs().length === 2);
    assert.deepEqual(subOutputs(), ["b:10", "a:2"]);
    // Instance b has four releases left: its next message is passed through.
    await sub({ instance: "b", value: 11 });
    await sub({ instance: "a", value: 3 });
    await waitFor("the passed-through message", () => subOutputs().length === 3);
    await sleep(300);
    assert.deepEqual(subOutputs(), ["b:10", "a:2", "b:11"]);
    await sub({ instance: "a", count: 1 });
    await waitFor("the last message", () => subOutputs().length === 4);
    await sub({ instance: "b", count: 0 });

    // Keep the template and B configured while disabling, then deleting A.
    await sub({ instance: "a", value: 4 });
    await waitFor("A to store its last message", () => red.events("sub-complete").some((entry) => entry.payload === 4));
    const disabled = buildFlows();
    disabled.find((node) => node.id === SUBFLOW_INSTANCES.a).d = true;
    const beforeDisable = red.output.length;
    await red.deploy(disabled);
    assert.ok(fs.existsSync(directory("a")));
    assert.doesNotMatch(red.output.slice(beforeDisable), /was deleted while it still held/);
    await sub({ instance: "a", count: 1 });
    await sub({ instance: "b", count: 1 });
    await sub({ instance: "b", value: 12 });
    await waitFor("B still runs while A is disabled", () => subOutputs().includes("b:12"));
    assert.ok(!subOutputs().includes("a:4"));
    await red.deploy(buildFlows());
    const beforeDelete = red.output.length;
    await red.deploy(buildFlows().filter((node) => node.id !== SUBFLOW_INSTANCES.a));
    const warning = red.output.slice(beforeDelete).split("\n").find((line) => /was deleted while it still held 1 message/.test(line));
    assert.ok(warning, "the deleted instance A reports its remaining message");
    assert.ok(warning.includes(directory("a")), warning);
    assert.ok(!warning.includes(directory("b")), warning);
    await red.deploy(buildFlows());
    await sub({ instance: "a", count: 1 });
    await waitFor("restored instance A", () => subOutputs().includes("a:4"));
  });

  await exerciseImportedFlows({ red, scenario, waitFor, buildFlows, fn, record: RECORD, tab: TAB_ID, pkg: PACKAGE.name });

  await scenario("the msgQueueDir setting moves the storage", async () => {
    await red.stop();
    // The empty queue of the previous step; it must not come back.
    fs.rmSync(red.queueDir, { recursive: true, force: true });
    const custom = path.join(work, "queues elsewhere");
    writeSettings(`  msgQueueDir: ${JSON.stringify(custom)},\n`);
    red.forget();
    await red.start();
    await red.expectStatus("0 queued");
    await red.store(1, 2);
    await red.expectStatus("2 queued");
    assert.ok(fs.readdirSync(queueDirectory({ userDir, msgQueueDir: custom }, QUEUE_ID)).some((name) => name.endsWith(".mqj")));
    assert.equal(fs.existsSync(red.queueDir), false, "nothing is written to the default location");
    await red.stop();
    red.forget();
    await red.start();
    await red.expectStatus("2 queued");
    await red.release(2);
    await red.waitForOutputs([1, 2]);
  });

  await scenario("Node-RED shuts down cleanly and logged no errors", async () => {
    const result = await red.stop();
    assert.equal(result.code, 0);
    const problems = red.allOutput.split("\n").filter((line) => /\[error\]|uncaught|unhandled|MaxListenersExceeded/i.test(line));
    assert.deepEqual(problems, []);
  });
});
