"use strict";

/*
 * Starts a local Node-RED for trying the nodes by hand: npm run dev
 *
 * The user directory is .dev/userdir in this repository (ignored by git).
 * The package is linked into it, so a restart picks up changes to the node
 * files. The first start loads the example flows. The editor listens on
 * http://127.0.0.1:1890 (set PORT to change it).
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { locateNodeRed, ROOT, NOT_FOUND } = require("./node-red");

const nodeRed = locateNodeRed();
if (nodeRed === null) {
  console.error(NOT_FOUND);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const port = Number(process.env.PORT) || 1890;
const userDir = path.join(ROOT, ".dev", "userdir");
const link = path.join(userDir, "node_modules", ...pkg.name.split("/"));

fs.mkdirSync(path.dirname(link), { recursive: true });
if (!fs.existsSync(link)) {
  fs.symlinkSync(ROOT, link, "junction");
}
fs.writeFileSync(path.join(userDir, "package.json"), JSON.stringify({ name: "msg-queue-dev-userdir", version: "0.0.0", private: true }, null, 2));
fs.writeFileSync(
  path.join(userDir, "settings.js"),
  `module.exports = {
  uiPort: ${port},
  uiHost: "127.0.0.1",
  flowFile: "flows.json",
  credentialSecret: false,
  telemetry: { enabled: false, updateNotification: false },
  editorTheme: { tours: false, projects: { enabled: false } },
  logging: { console: { level: "info", metrics: false, audit: false } },
};
`
);
const flowFile = path.join(userDir, "flows.json");
if (!fs.existsSync(flowFile)) {
  const examples = path.join(ROOT, "examples");
  const flows = fs
    .readdirSync(examples)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .flatMap((name) => JSON.parse(fs.readFileSync(path.join(examples, name), "utf8")));
  fs.writeFileSync(flowFile, JSON.stringify(flows, null, 2));
}

console.log(`Node-RED ${nodeRed.version} with ${pkg.name} ${pkg.version}: http://127.0.0.1:${port}`);
const env = { ...process.env };
delete env.NODE_RED_HOME;
const child = spawn(process.execPath, [nodeRed.entry, "--userDir", userDir, "--settings", path.join(userDir, "settings.js")], { cwd: userDir, env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code) => process.exit(code === null ? 1 : code));
