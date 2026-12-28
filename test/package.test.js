"use strict";

// Consistency of everything that is published: package.json, node files,
// editor files, translations and examples.

const assert = require("node:assert/strict");
const { execSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const nodes = pkg["node-red"].nodes;
const LANGUAGES = ["en-US", "de"];

function read(...parts) {
  return fs.readFileSync(path.join(ROOT, ...parts), "utf8");
}

function keysOf(value, prefix = "") {
  if (value === null || typeof value !== "object") {
    return [prefix];
  }
  return Object.keys(value).flatMap((key) => keysOf(value[key], prefix === "" ? key : `${prefix}.${key}`));
}

function lookup(catalog, key) {
  return key.split(".").reduce((value, part) => (value === undefined || value === null ? undefined : value[part]), catalog);
}

function placeholders(text) {
  return (text.match(/__[a-zA-Z]+__/g) || []).sort();
}

test("package.json describes a publishable Node-RED package", () => {
  assert.equal(pkg.name, "@compeso/node-red-contrib-msg-queue");
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.license, "MIT");
  assert.ok(pkg.keywords.includes("node-red"), "the keyword lists the package in the Node-RED library");
  assert.equal(pkg.engines.node, ">=22.0.0");
  assert.equal(pkg.engines["node-red"], ">=4.0.0");
  assert.equal(pkg["node-red"].version, pkg.engines["node-red"]);
  assert.equal(pkg.publishConfig.access, "public");
  for (const url of [pkg.repository.url, pkg.bugs.url, pkg.homepage]) {
    assert.ok(url.includes("github.com/Harpau/node-red-contrib-msg-queue"), url);
  }
  assert.equal(pkg.dependencies, undefined, "the package has no runtime dependencies");
  assert.ok(fs.existsSync(path.join(ROOT, "LICENSE")));
  assert.ok(fs.existsSync(path.join(ROOT, "README.md")));
  assert.ok(fs.existsSync(path.join(ROOT, "CHANGELOG.md")));
});

test("everything the nodes load at runtime is part of the published files", () => {
  for (const entry of ["nodes", "lib", "examples", "README.md", "CHANGELOG.md"]) {
    assert.ok(pkg.files.includes(entry), `${entry} is published`);
    assert.ok(fs.existsSync(path.join(ROOT, entry)), `${entry} exists`);
  }
  const published = pkg.files.filter((entry) => !entry.includes(".")).map((entry) => path.join(ROOT, entry) + path.sep);
  const pending = Object.values(nodes).map((file) => path.join(ROOT, file));
  const seen = new Set();
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    assert.ok(published.some((dir) => file.startsWith(dir)), `${path.relative(ROOT, file)} is inside a published directory`);
    for (const match of fs.readFileSync(file, "utf8").matchAll(/require\("([^"]+)"\)/g)) {
      const request = match[1];
      if (request.startsWith(".")) {
        pending.push(require.resolve(path.resolve(path.dirname(file), request)));
      } else {
        assert.ok(request.startsWith("node:"), `${path.relative(ROOT, file)} requires only Node.js built-ins, found ${request}`);
      }
    }
  }
  assert.ok(seen.size >= 5);
});

test("published files have the same line endings on every system", () => {
  // Otherwise a package that is packed on Windows differs from the others.
  const files = pkg.files.flatMap((entry) => {
    const full = path.join(ROOT, entry);
    return fs.statSync(full).isDirectory() ? fs.readdirSync(full, { recursive: true }).map((name) => path.join(full, name)) : [full];
  });
  for (const file of [...files, path.join(ROOT, "package.json"), path.join(ROOT, "LICENSE")]) {
    if (fs.statSync(file).isFile()) {
      assert.ok(!fs.readFileSync(file).includes("\r"), `${path.relative(ROOT, file)} has no carriage return`);
    }
  }
});

test("tests and development files are not published", () => {
  for (const entry of ["test", "e2e", "docs", ".github", "AGENTS.md"]) {
    assert.ok(!pkg.files.includes(entry), `${entry} is not published`);
  }
});

test("package.json, runtime files and editor files agree on the node types", () => {
  assert.deepEqual(Object.keys(nodes).sort(), ["msg-queue", "msg-queue control"]);
  for (const [type, file] of Object.entries(nodes)) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} exists`);
    const registered = [];
    require(path.join(ROOT, file))({
      nodes: {
        registerType(name) {
          registered.push(name);
        },
      },
    });
    assert.deepEqual(registered, [type], `${file} registers exactly its own type`);

    const html = read(file.replace(/\.js$/, ".html"));
    assert.deepEqual(
      Array.from(html.matchAll(/RED\.nodes\.registerType\("([^"]+)"/g), (match) => match[1]),
      [type]
    );
    assert.deepEqual(
      Array.from(html.matchAll(/data-template-name="([^"]+)"/g), (match) => match[1]),
      [type]
    );
    const icon = /icon: "([^"]+\.svg)"/.exec(html);
    assert.ok(icon, `${type} has an icon`);
    assert.match(html, /inputLabels: function/, `${type} names its input`);
    assert.ok(fs.existsSync(path.join(ROOT, "nodes", "icons", icon[1])), `${icon[1]} exists`);
  }
});

test("the editor accepts only queues reachable from the control node", () => {
  const html = read("nodes", "msg-queue-control.html");
  const targets = [
    { id: "local", type: "msg-queue", z: "tab1" },
    { id: "remote", type: "msg-queue", z: "tab2" },
    { id: "inner", type: "msg-queue", z: "subflow1" },
    { id: "otherInner", type: "msg-queue", z: "subflow2" },
    { id: "debug", type: "debug", z: "tab1" },
  ];
  let definition;
  const nodes = {
    registerType(type, def) {
      definition = def;
    },
    node(id) {
      return targets.find((node) => node.id === id);
    },
    subflow(id) {
      return id === "subflow1" || id === "subflow2";
    },
  };
  vm.runInNewContext(html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1], { RED: { nodes } });
  const property = definition.defaults.queue;
  assert.equal(property.type, "msg-queue", "Node-RED remaps typed node references on copy and import");
  assert.equal(property.required, true);
  for (const [source, allowed] of [["tab1", ["local", "remote"]], ["subflow1", ["local", "remote", "inner"]]]) {
    for (const id of [...targets.map((node) => node.id), "", "missing"]) {
      assert.equal(property.validate.call({ z: source }, id), allowed.includes(id), `${source} -> ${id}`);
    }
  }
  // An input with the id of the property would make the editor treat the
  // queue as a config node when the dialog is saved, which fails.
  assert.doesNotMatch(html, /id="node-input-queue"/);
  assert.match(html, /oneditsave/);
});

// Runs the editor scripts of both nodes against a stand-in for the Node-RED
// editor. `flow` is the list of nodes the editor knows; tests change it and
// emit the events the editor emits. Timers are collected and run by the test.
function loadEditor(flow, { subflows = ["subflow1", "subflow2"], files = ["msg-queue.html", "msg-queue-control.html"] } = {}) {
  const definitions = {};
  const handlers = {};
  const timers = [];
  const editor = { definitions, handlers, timers, redraws: 0, validated: [] };
  const RED = {
    nodes: {
      registerType(type, definition) {
        definitions[type] = definition;
      },
      getType(type) {
        return definitions[type];
      },
      node(id) {
        return flow.find((node) => node.id === id);
      },
      eachNode(callback) {
        flow.slice().forEach(callback);
      },
      subflow(id) {
        return subflows.includes(id) ? { id, name: id } : undefined;
      },
      workspace(id) {
        return subflows.includes(id) ? undefined : { id, label: id };
      },
    },
    events: {
      on(name, handler) {
        (handlers[name] = handlers[name] || []).push(handler);
      },
      off(name, handler) {
        const index = (handlers[name] || []).indexOf(handler);
        if (index !== -1) {
          handlers[name].splice(index, 1);
        }
      },
    },
    editor: {
      // As in the editor: a node is valid when every property passes its
      // own check, and a node whose validity changed is drawn again.
      validateNode(node) {
        const before = node.valid;
        node.valid = Object.entries(definitions[node.type].defaults).every(([name, property]) => !property.validate || property.validate.call(node, node[name]));
        if (before !== node.valid) {
          node.dirty = true;
        }
        editor.validated.push(node.id);
        return node.valid;
      },
    },
    view: {
      redraw() {
        editor.redraws++;
      },
      reveal() {},
    },
  };
  // The few jQuery calls the queue dialog makes: elements keep their text
  // and their children.
  const elements = {};
  const element = () => {
    const self = {
      children: [],
      ownText: "",
      empty() {
        self.children = [];
        return self;
      },
      css() {
        return self;
      },
      on() {
        return self;
      },
      text(value) {
        if (value === undefined) {
          return self.ownText + self.children.map((child) => child.text()).join("");
        }
        self.ownText = String(value);
        return self;
      },
      appendTo(parent) {
        parent.children.push(self);
        return self;
      },
    };
    return self;
  };
  const $ = (selector) => (selector.startsWith("<") ? element() : (elements[selector] = elements[selector] || element()));
  const context = {
    RED,
    $,
    setTimeout(callback) {
      timers.push(callback);
      return timers.length;
    },
  };
  for (const file of files) {
    vm.runInNewContext(read("nodes", file).match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1], context);
  }
  editor.emit = (name, node) => (handlers[name] || []).slice().forEach((handler) => handler(node));
  editor.runTimers = () => {
    const due = timers.splice(0);
    due.forEach((callback) => callback());
    return due.length;
  };
  // The rows of the list in the dialog of a queue, as the user reads them.
  editor.controlsListedFor = (queue) => {
    definitions["msg-queue"].oneditprepare.call({ ...queue, _: (key) => key });
    return elements["#node-input-msg-queue-controls"].children.map((row) => (row.children.length > 0 ? row.children[0].text() : row.text()));
  };
  return editor;
}

test("control nodes are checked again when a queue is removed, restored, moved or renamed", () => {
  const queue = { id: "queue", type: "msg-queue", z: "tab1", name: "Orders" };
  const control = { id: "control", type: "msg-queue control", z: "tab1", name: "", queue: "queue", valid: true };
  const elsewhere = { id: "elsewhere", type: "msg-queue control", z: "tab2", name: "", queue: "queue", valid: true };
  const debug = { id: "debug", type: "debug", z: "tab1" };
  const flow = [queue, control, elsewhere, debug];
  const editor = loadEditor(flow);
  const definition = editor.definitions["msg-queue control"];
  const EVENTS = ["nodes:add", "nodes:change", "nodes:remove"];

  assert.equal(typeof definition.onpaletteadd, "function", "the control node type starts watching when it enters the palette");
  assert.deepEqual(editor.handlers, {}, "loading the script alone registers nothing");
  definition.onpaletteadd();
  definition.onpaletteadd();
  assert.deepEqual(Object.keys(editor.handlers).sort(), EVENTS);
  for (const name of EVENTS) {
    assert.equal(editor.handlers[name].length, 1, `${name} has one handler, also after the type was added twice`);
  }

  // The user deletes the queue: the editor removes the node and says so.
  flow.splice(flow.indexOf(queue), 1);
  editor.emit("nodes:remove", queue);
  editor.emit("nodes:change", elsewhere);
  editor.emit("nodes:remove", debug);
  assert.equal(control.valid, true, "the check waits until the editor has finished the current change");
  assert.equal(editor.timers.length, 1, "one pass covers every node event of the same turn");
  assert.equal(editor.runTimers(), 1);
  assert.equal(control.valid, false, "a control node without its queue is invalid, which the deploy dialog reads");
  assert.equal(elsewhere.valid, false);
  assert.equal(control.dirty, true, "and is drawn again with its marker and its default label");
  assert.equal(editor.redraws, 1);
  assert.equal(definition.label.call({ ...control, _: (key) => key }), "msg queue control");

  // Undo puts the queue back.
  flow.push(queue);
  editor.emit("nodes:add", queue);
  assert.equal(editor.runTimers(), 1);
  assert.equal(control.valid, true);
  assert.equal(elsewhere.valid, true);
  assert.equal(editor.redraws, 2);

  // A renamed queue changes the label of its control nodes, not their validity.
  control.dirty = false;
  queue.name = "Jobs";
  editor.emit("nodes:change", queue);
  editor.runTimers();
  assert.equal(control.valid, true);
  assert.equal(control.dirty, true, "the label names the queue and is drawn again");

  // Moved into a subflow, the queue is out of reach for a control node on a tab.
  queue.z = "subflow1";
  editor.emit("nodes:change", queue);
  editor.runTimers();
  assert.equal(control.valid, false);
  queue.z = "tab1";
  editor.emit("nodes:change", queue);
  editor.runTimers();
  assert.equal(control.valid, true);

  // A control node that comes back with an old result is checked as well.
  control.valid = false;
  editor.emit("nodes:add", control);
  editor.runTimers();
  assert.equal(control.valid, true);

  // Other nodes cost nothing.
  editor.validated.length = 0;
  editor.emit("nodes:add", debug);
  editor.emit("nodes:change", debug);
  editor.emit("nodes:remove", debug);
  assert.equal(editor.timers.length, 0);
  assert.deepEqual(editor.validated, []);

  // Leaving the palette stops the watching.
  definition.onpaletteremove();
  for (const name of EVENTS) {
    assert.deepEqual(editor.handlers[name], [], `${name} has no handler left`);
  }
});

test("the editor accepts a fixed number only if the queue does", () => {
  const { parseCount } = require("../nodes/msg-queue-control");
  const editor = loadEditor([]);
  const definition = editor.definitions["msg-queue control"];
  const { count, countType } = definition.defaults;
  assert.equal(countType.value, "payload", "a new control node follows msg.payload");
  const valid = (node, value) => count.validate.call(node, value);
  const values = ["0", "1", "008", "9007199254740991", "9007199254740992", "", "-1", "1.5", "1e3", " 1", "1\n", "abc", undefined];
  for (const value of values) {
    assert.equal(valid({ countType: "num" }, value), typeof value === "string" && parseCount(value) !== null, `number ${JSON.stringify(value)}`);
    // Nodes of earlier versions have neither property.
    assert.equal(valid({}, value), true, `payload ${JSON.stringify(value)}`);
    assert.equal(valid({ countType: "payload" }, value), true);
  }
  assert.equal(valid({ countType: "num" }, "${COUNT}"), true, "Node-RED puts in the environment variable");

  const label = (node) => definition.label.call({ z: "tab1", queue: "q", _: (key, values) => `${key} ${JSON.stringify(values)}`, ...node });
  assert.equal(label({ countType: "num", count: "3" }), 'msg-queue-control.label.release {"count":"3"}');
  assert.equal(label({ countType: "num", count: "3", name: "next" }), "next");
  assert.equal(label({ countType: "payload", count: "3" }), "msg queue control");
  assert.equal(label({ countType: "num", count: "3", mode: "add" }), 'msg-queue-control.label.more {"count":"3"}');
  assert.equal(definition.defaults.mode.value, "set", "a new control node replaces the number, like those of earlier versions");
});

test("the dialog of a queue lists only the control nodes that can reach it", () => {
  const onTab = { id: "onTab", type: "msg-queue", z: "tab1", name: "on a tab" };
  const inner = { id: "inner", type: "msg-queue", z: "subflow1", name: "in a subflow" };
  const lonely = { id: "lonely", type: "msg-queue", z: "subflow2", name: "only out of reach" };
  const control = (name, z, queue) => ({ id: name, type: "msg-queue control", z, name, queue });
  const flow = [
    onTab,
    inner,
    lonely,
    control("same tab", "tab1", "onTab"),
    control("other tab", "tab2", "onTab"),
    control("from a subflow", "subflow1", "onTab"),
    control("same subflow", "subflow1", "inner"),
    control("tab into subflow", "tab1", "inner"),
    control("other subflow", "subflow2", "inner"),
    control("tab into subflow 2", "tab2", "lonely"),
    control("another queue", "tab1", "missing"),
  ];
  const editor = loadEditor(flow);
  assert.deepEqual(editor.controlsListedFor(onTab), ["same tab", "other tab", "from a subflow"]);
  assert.deepEqual(editor.controlsListedFor(inner), ["same subflow"]);
  assert.deepEqual(editor.controlsListedFor(lonely), ["msg-queue.label.no-controls"]);

  // The rule is the one the control node type validates with.
  const validate = editor.definitions["msg-queue control"].defaults.queue.validate;
  for (const candidate of flow.filter((node) => node.type === "msg-queue control" && node.queue === "inner")) {
    assert.equal(validate.call(candidate, "inner"), candidate.name === "same subflow", candidate.name);
  }

  // Without the control node type there is nobody to list.
  const alone = loadEditor(flow, { files: ["msg-queue.html"] });
  assert.deepEqual(alone.controlsListedFor(onTab), ["msg-queue.label.no-controls"]);
});

test("every node has help text and translations in English and German", () => {
  for (const [type, file] of Object.entries(nodes)) {
    const base = path.basename(file, ".js");
    for (const language of LANGUAGES) {
      const help = read("nodes", "locales", language, `${base}.html`);
      assert.deepEqual(
        Array.from(help.matchAll(/data-help-name="([^"]+)"/g), (match) => match[1]),
        [type],
        `${language} help of ${type}`
      );
      assert.ok(help.length > 500, `${language} help of ${type} has content`);
      JSON.parse(read("nodes", "locales", language, `${base}.json`));
    }
    const english = read("nodes", "locales", "en-US", `${base}.html`);
    const german = read("nodes", "locales", "de", `${base}.html`);
    const structure = (html) => Array.from(html.matchAll(/<(h3|h4|dt|li|p)\b/g), (match) => match[1]).join(" ");
    assert.equal(structure(german), structure(english), `the German help of ${type} has the same structure as the English one`);
  }
});

test("English and German translations have the same keys and placeholders", () => {
  for (const file of Object.values(nodes)) {
    const base = path.basename(file, ".js");
    const english = JSON.parse(read("nodes", "locales", "en-US", `${base}.json`));
    const german = JSON.parse(read("nodes", "locales", "de", `${base}.json`));
    assert.deepEqual(keysOf(german).sort(), keysOf(english).sort(), base);
    for (const key of keysOf(english)) {
      assert.deepEqual(placeholders(lookup(german, key)), placeholders(lookup(english, key)), `placeholders of ${key}`);
      assert.notEqual(lookup(german, key).trim(), "", key);
    }
  }
});

test("every translation key used by a node exists, and every key is used", () => {
  for (const file of Object.values(nodes)) {
    const base = path.basename(file, ".js");
    const catalog = JSON.parse(read("nodes", "locales", "en-US", `${base}.json`));
    const sources = read(file) + read(file.replace(/\.js$/, ".html"));
    const used = new Set();
    for (const match of sources.matchAll(/(?:RED\._|node\._|this\._)\(\s*(?:[a-z]+ \? )?"([a-z-]+\.[a-zA-Z.-]+)"(?: : "([a-z-]+\.[a-zA-Z.-]+)")?/g)) {
      used.add(match[1]);
      if (match[2]) {
        used.add(match[2]);
      }
    }
    for (const match of sources.matchAll(/data-i18n="(?:\[[a-z]+\])?([a-z-]+\.[a-zA-Z.-]+)"/g)) {
      used.add(match[1]);
    }
    assert.ok(used.size > 5, `${base} uses translations`);
    for (const key of used) {
      assert.equal(typeof lookup(catalog, key), "string", `${key} is defined`);
    }
    for (const key of keysOf(catalog)) {
      assert.ok(used.has(key), `${key} is used by ${base}`);
    }
  }
});

test("status texts and log messages contain the values the node passes", () => {
  const catalog = JSON.parse(read("nodes", "locales", "en-US", "msg-queue.json"))["msg-queue"];
  assert.deepEqual(placeholders(catalog.status.holding), ["__queued__"]);
  assert.deepEqual(placeholders(catalog.status.releasing), ["__queued__", "__remaining__"]);
  assert.deepEqual(placeholders(catalog.status.passing), ["__remaining__"]);
  assert.deepEqual(placeholders(catalog.warn.orphaned), ["__directory__", "__queued__"]);
  assert.deepEqual(placeholders(catalog.warn.dropped), ["__properties__"]);
  assert.deepEqual(placeholders(catalog.log.opened), ["__directory__"]);
  assert.deepEqual(placeholders(catalog.log.restored), ["__directory__", "__queued__", "__remaining__"]);
  assert.deepEqual(placeholders(catalog.errors["in-use"]), ["__directory__", "__pid__"]);
});

test("the example flows are valid and use only core nodes and the nodes of this package", () => {
  const core = new Set(["tab", "comment", "inject", "debug", "delay", "change"]);
  const files = fs.readdirSync(path.join(ROOT, "examples")).filter((name) => name.endsWith(".json"));
  assert.ok(files.length >= 2);
  const allIds = new Set();
  for (const name of files) {
    const flow = JSON.parse(read("examples", name));
    assert.ok(Array.isArray(flow), name);
    const ids = new Set(flow.map((node) => node.id));
    assert.equal(ids.size, flow.length, `${name}: ids are unique`);
    for (const node of flow) {
      assert.ok(!allIds.has(node.id), `${name}: id ${node.id} is not used by another example`);
      allIds.add(node.id);
      assert.ok(core.has(node.type) || Object.keys(nodes).includes(node.type), `${name}: unexpected node type ${node.type}`);
      for (const target of (node.wires || []).flat()) {
        assert.ok(ids.has(target), `${name}: wire to existing node`);
      }
      if (node.type !== "tab") {
        assert.ok(ids.has(node.z), `${name}: node is on the example tab`);
      }
      if (node.type === "msg-queue control") {
        const target = flow.find((candidate) => candidate.id === node.queue);
        assert.equal(target && target.type, "msg-queue", `${name}: control node points to a queue`);
        assert.deepEqual(node.wires, []);
      }
    }
    assert.ok(flow.some((node) => node.type === "msg-queue"), `${name} contains a queue`);
    assert.ok(flow.filter((node) => node.type === "msg-queue control").length >= 2, `${name} shows several control nodes`);
    assert.doesNotMatch(JSON.stringify(flow), /credentials|password|token|https?:\/\//i);
  }
});

test("the README documents the nodes, the guarantees and the limits", () => {
  const readme = read("README.md");
  for (const expected of [
    "@compeso/node-red-contrib-msg-queue",
    "msg-queue control",
    "npm install @compeso/node-red-contrib-msg-queue",
    "msgQueueDir",
    "msg.reset",
    "power failure",
    "without encryption",
    "can no longer be answered",
    "msg.status.queued",
    "msg.status.remaining",
    "queue.json",
    `Node.js \`${pkg.engines.node}\``,
    `Node-RED \`${pkg.engines["node-red"]}\``,
  ]) {
    assert.ok(readme.includes(expected), `README mentions ${expected}`);
  }
  for (const name of fs.readdirSync(path.join(ROOT, "examples"))) {
    assert.ok(readme.includes(path.basename(name, ".json")), `README describes the example ${name}`);
  }
});

test("links in the README and the help texts lead to files of this repository", () => {
  const repository = "github.com/Harpau/node-red-contrib-msg-queue";
  const texts = { "README.md": read("README.md") };
  for (const file of Object.values(nodes)) {
    for (const language of LANGUAGES) {
      const name = path.join("nodes", "locales", language, `${path.basename(file, ".js")}.html`);
      texts[name] = read(name);
      assert.ok(texts[name].includes(`https://${repository}#readme`), `${name} links to the README`);
    }
  }
  let files = 0;
  for (const [name, text] of Object.entries(texts)) {
    const targets = Array.from(text.matchAll(/\]\(([^)\s]+)\)|(?:href|src)="([^"]+)"/g), (match) => match[1] || match[2]);
    for (const target of targets) {
      // npm and the Flow Library show the README without the repository, and
      // docs is not part of the package: relative links would lead nowhere.
      assert.match(target, /^https:\/\//, `${name}: ${target} is absolute`);
      const match = /^https:\/\/(?:github\.com\/Harpau\/node-red-contrib-msg-queue\/blob|raw\.githubusercontent\.com\/Harpau\/node-red-contrib-msg-queue)\/main\/([^#?]+)$/.exec(target);
      if (match) {
        files += 1;
        assert.ok(fs.existsSync(path.join(ROOT, match[1])), `${name}: ${match[1]} exists`);
      } else {
        assert.match(target, /^https:\/\/github\.com\/Harpau\/node-red-contrib-msg-queue(#readme|\/issues)$/, `${name}: ${target}`);
      }
    }
  }
  assert.ok(files >= 4);
});

test("the documented command prints the directory name a queue really uses", () => {
  const { queueDirectory } = require("../lib/queue-directory");
  const storage = read("docs", "STORAGE.md");
  const shown = /```bash\r?\n(node -p "[^"\r\n]+" (\S+))\r?\n```\r?\n\r?\n```text\r?\n(~[0-9a-f]{64})\r?\n```/.exec(storage);
  assert.ok(shown, "docs/STORAGE.md shows the command and its output");
  const [, command, id, name] = shown;
  assert.equal(name, path.basename(queueDirectory({ userDir: ROOT }, id)));
  // Run as written, in the default shell of the platform, with this Node.js.
  const printed = execSync(command.replace(/^node /, `"${process.execPath}" `), { encoding: "utf8" }).trim();
  assert.equal(printed, name);

  // The same rule for a queue inside a subflow instance, as the document says.
  const inSubflow = "5f3c1a9be21d48a7-a1b2c3d4e5f60718";
  const hash = createHash("sha256").update(inSubflow, "utf16le").digest("hex");
  assert.equal(path.basename(queueDirectory({ userDir: ROOT }, inSubflow)), `~${hash}`);
});

test("the changelog has an entry for the current version", () => {
  assert.match(read("CHANGELOG.md"), new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")}( |$)`, "m"));
});
