"use strict";

// Finds the Node-RED installation used by the end-to-end test and by the
// development server.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const NPM_OPTIONS = { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", shell: process.platform === "win32" };

/**
 * Looks in NODE_RED_DIR, then in node_modules/node-red of this repository
 * (for example after `npm install --no-save node-red`), then in the global
 * npm directory. Returns null when Node-RED is not found.
 */
function locateNodeRed() {
  const candidates = [];
  if (process.env.NODE_RED_DIR) {
    candidates.push(path.resolve(process.env.NODE_RED_DIR));
  }
  candidates.push(path.join(ROOT, "node_modules", "node-red"));
  try {
    candidates.push(path.join(execFileSync("npm", ["root", "-g"], NPM_OPTIONS).trim(), "node-red"));
  } catch (_) {
    // No global npm directory.
  }
  for (const dir of candidates) {
    const manifest = path.join(dir, "package.json");
    if (fs.existsSync(manifest) && fs.existsSync(path.join(dir, "red.js"))) {
      return { dir, entry: path.join(dir, "red.js"), version: JSON.parse(fs.readFileSync(manifest, "utf8")).version };
    }
  }
  return null;
}

const NOT_FOUND = "Node-RED was not found. Install it (npm install --no-save node-red) or set NODE_RED_DIR.";

module.exports = { locateNodeRed, ROOT, NPM_OPTIONS, NOT_FOUND };
