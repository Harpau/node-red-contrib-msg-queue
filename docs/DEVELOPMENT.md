# Development

```bash
npm test               # unit tests, no Node-RED needed
npm run test:coverage  # the same tests, and which part of lib and nodes they run
npm run test:e2e       # installs the packed package into a real Node-RED and
                       # tests it across restarts and killed processes
npm run dev            # starts a local Node-RED with the example flows on
                       # http://127.0.0.1:1890
```

`npm run test:e2e` and `npm run dev` use the Node-RED found in `NODE_RED_DIR`,
in `node_modules/node-red` (`npm install --no-save node-red`) or in the global
npm directory.

[AGENTS.md](../AGENTS.md) (in German) describes the structure of the code, the
invariants of the storage and the rules for changes.
