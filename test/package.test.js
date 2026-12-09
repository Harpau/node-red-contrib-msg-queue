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
    `Node.js \`${pkg.engines.node}\``,
    `Node-RED \`${pkg.engines["node-red"]}\``,
  ]) {
    assert.ok(readme.includes(expected), `README mentions ${expected}`);
  }
  for (const name of fs.readdirSync(path.join(ROOT, "examples"))) {
    assert.ok(readme.includes(path.basename(name, ".json")), `README describes the example ${name}`);
  }
});

test("the README command prints the directory name a queue really uses", () => {
  const { queueDirectory } = require("../lib/queue-directory");
  const readme = read("README.md");
  const shown = /```bash\r?\n(node -p "[^"\r\n]+" (\S+))\r?\n```\r?\n\r?\n```text\r?\n(~[0-9a-f]{64})\r?\n```/.exec(readme);
  assert.ok(shown, "the README shows the command and its output");
  const [, command, id, name] = shown;
  assert.equal(name, path.basename(queueDirectory({ userDir: ROOT }, id)));
  // Run as written, in the default shell of the platform, with this Node.js.
  const printed = execSync(command.replace(/^node /, `"${process.execPath}" `), { encoding: "utf8" }).trim();
  assert.equal(printed, name);

  // The same rule for a queue inside a subflow instance, as the README says.
  const inSubflow = "5f3c1a9be21d48a7-a1b2c3d4e5f60718";
  const hash = createHash("sha256").update(inSubflow, "utf16le").digest("hex");
  assert.equal(path.basename(queueDirectory({ userDir: ROOT }, inSubflow)), `~${hash}`);
});

test("the changelog has an entry for the current version", () => {
  assert.match(read("CHANGELOG.md"), new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")}( |$)`, "m"));
});
