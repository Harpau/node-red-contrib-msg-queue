"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Drive the actual inject nodes through their editor endpoint, so these flows
// also run unchanged after a full deploy or a restart.
function inject(red, id, payload) {
  const body = payload === undefined ? {} : { __user_inject_props__: [{ p: "payload", v: payload, vt: "str" }] };
  return red.post(`/inject/${id}`, body);
}

async function exerciseImportedFlows({ red, scenario, waitFor, buildFlows, fn, record, tab, pkg }) {
  function button(id, target, payload, payloadType = "str") {
    return { id, z: tab, type: "inject", props: [{ p: "payload" }], payload, payloadType, wires: [[target]] };
  }

  function observer(id, expression, z = tab) {
    return { ...fn(id, id, 0, `const entry = ${expression};\n${record}\nreturn null;`, [], 120), z };
  }

  await scenario("imported queues with similar node ids retain distinct outputs across deploy and restart", async () => {
    const ids = ["linie A", "linie_A", "ARCHIV", "archiv"];
    const flows = buildFlows();
    for (const [i, id] of ids.entries()) {
      flows.push(
        { id, z: tab, type: "msg-queue", wires: [[`collector-${i}`]] },
        { id: `control-${i}`, z: tab, type: "msg-queue control", queue: id, wires: [] },
        button(`store-${i}`, id, id),
        button(`release-${i}`, `control-${i}`, "1", "num"),
        observer(`collector-${i}`, `{t:"isolated", destination:${JSON.stringify(id)}, payload:msg.payload}`),
        { id: `complete-${i}`, z: tab, type: "complete", scope: [id], wires: [["stores-received"]] }
      );
    }
    flows.push(observer("stores-received", '{t:"isolated-store", payload:msg.payload}'));
    await red.deploy(flows);
    for (const change of ["deploy", "restart"]) {
      red.forget();
      for (let i = 0; i < ids.length; i++) {
        await inject(red, `store-${i}`, `${change} ${i}`);
      }
      await waitFor("each original queue to confirm its message", () => red.events("isolated-store").length === ids.length);
      if (change === "deploy") {
        await red.deploy(flows);
      } else {
        await red.stop();
        await red.start();
      }
      for (let i = 0; i < ids.length; i++) {
        await inject(red, `release-${i}`);
        const entries = await waitFor("released message", () => {
          const outputs = red.events("isolated");
          return outputs.length > i && outputs;
        });
        assert.deepEqual(entries[i], { t: "isolated", destination: ids[i], payload: `${change} ${i}` });
      }
    }
  });

  await scenario("Function-node data and Error fields survive removal of callbacks and a restart", async () => {
    const flows = buildFlows();
    flows.push(
      button("emit-function-message", "build-function-message", "nested"),
      fn("build-function-message", "create in Function context", 1, [
        'if (msg.payload === "new") return { payload: 43, callback() {} };',
        'msg.payload = { value: 42, callback() {} };',
        'msg.systemError = Object.assign(new Error("disk"), { code: "ENOSPC", syscall: "write" });',
        'msg.lookup = new Map([["payload", msg.payload]]);',
        'msg.cycle = msg;',
        'return msg;',
      ].join("\n"), [["function-queue"]], 120),
      { id: "function-queue", type: "msg-queue", z: tab, wires: [["function-output"]] },
      { id: "function-release", type: "msg-queue control", z: tab, queue: "function-queue", wires: [] },
      button("release-function-messages", "function-release", "2", "num"),
      { id: "function-complete", type: "complete", z: tab, scope: ["function-queue"], wires: [["function-stored"]] },
      observer("function-stored", '{t:"function-stored"}'),
      observer("function-output", `{t:"function-output", value:typeof msg.payload === "object" ? msg.payload.value : msg.payload,
        rootCallback: "callback" in msg, nestedCallback: typeof msg.payload === "object" && "callback" in msg.payload,
        error:msg.systemError && [Object.prototype.toString.call(msg.systemError), msg.systemError.message, msg.systemError.code, msg.systemError.syscall],
        aliases: !!msg.lookup && msg.lookup.get("payload") === msg.payload && msg.cycle === msg}`)
    );
    await red.deploy(flows);
    red.forget();
    const before = red.output.length;
    await inject(red, "emit-function-message", "nested");
    await inject(red, "emit-function-message", "new");
    await waitFor("the two Function messages to complete or fail", () => red.events("function-stored").length + red.events("error").length >= 2);
    assert.deepEqual(red.events("error"), []);
    const dropped = red.output.slice(before).split("\n").filter((line) => line.includes("removed before queueing:"));
    assert.deepEqual(dropped.map((line) => line.split("removed before queueing: ")[1]).sort(), ["msg.callback", "msg.payload.callback"]);
    await red.stop();
    await red.start();
    await inject(red, "release-function-messages");
    await waitFor("both Function messages to return", () => red.events("function-output").length === 2);
    assert.deepEqual(red.events("function-output"), [
      { t: "function-output", value: 42, rootCallback: false, nestedCallback: false, error: ["[object Error]", "disk", "ENOSPC", "write"], aliases: true },
      { t: "function-output", value: 43, rootCallback: false, nestedCallback: false, aliases: false },
    ]);
  });

  await scenario("an http response node behind the queue reports that the request can no longer be answered", async () => {
    const flows = buildFlows();
    flows.push(
      { id: "late-request", type: "http in", z: tab, name: "", url: "/e2e/late", method: "post", upload: false, swaggerDoc: "", wires: [["late-queue", "early-response"]] },
      { id: "early-response", type: "http response", z: tab, name: "", statusCode: "", headers: {}, wires: [] },
      { id: "late-queue", type: "msg-queue", z: tab, wires: [["late-response"]] },
      { id: "late-control", type: "msg-queue control", z: tab, queue: "late-queue", wires: [] },
      button("late-release", "late-control", "1", "num"),
      { id: "late-response", type: "http response", z: tab, name: "", statusCode: "", headers: {}, wires: [] }
    );
    await red.deploy(flows);
    red.forget();
    const before = red.output.length;
    await red.post("/e2e/late", { order: 1 });
    await inject(red, "late-release");
    await waitFor("the warning of the http response node", () => /\[http response:late-response\] No response object/.test(red.output.slice(before)));
    assert.deepEqual(red.events("error"), []);
  });

  await scenario("a flow with many queues and control nodes starts without a listener warning", async () => {
    const flows = buildFlows();
    for (let i = 0; i < 12; i++) {
      flows.push(
        { id: `many-queue-${i}`, type: "msg-queue", z: tab, wires: [[]] },
        { id: `many-control-${i}`, type: "msg-queue control", z: tab, queue: `many-queue-${i}`, wires: [] }
      );
    }
    await red.deploy(flows);
    await red.stop();
    await red.start();
    assert.doesNotMatch(red.allOutput, /MaxListenersExceededWarning/);
  });

  await scenario("a fixed number ignores the content of the message, and a status node receives the numbers", async () => {
    const flows = buildFlows();
    flows.push(
      button("fixed-store", "fixed-queue", "job"),
      { id: "fixed-queue", type: "msg-queue", z: tab, wires: [["fixed-output"]] },
      observer("fixed-output", '{t:"fixed", payload:msg.payload}'),
      { id: "fixed-control", type: "msg-queue control", z: tab, queue: "fixed-queue", countType: "num", count: "2", wires: [] },
      { id: "fixed-release", z: tab, type: "inject", props: [{ p: "payload" }, { p: "reset", v: "true", vt: "bool" }], payload: "done", payloadType: "str", wires: [["fixed-control"]] },
      { id: "fixed-status", type: "status", z: tab, scope: ["fixed-queue"], wires: [["observe-fixed-status"]] },
      observer("observe-fixed-status", '{t:"fixed-status", queued:msg.status.queued, remaining:msg.status.remaining}')
    );
    await red.deploy(flows);
    const numbers = (queued, remaining) =>
      waitFor(`${queued} queued, ${remaining} remaining`, () => {
        const last = red.events("fixed-status").at(-1);
        return last && last.queued === queued && last.remaining === remaining;
      });
    red.forget();
    for (const payload of ["A", "B", "C"]) {
      await inject(red, "fixed-store", payload);
    }
    await numbers(3, 0);
    await inject(red, "fixed-release");
    await numbers(1, 0);
    await inject(red, "fixed-release");
    await numbers(0, 1);
    assert.deepEqual(red.events("fixed").map((event) => event.payload), ["A", "B", "C"]);
    assert.deepEqual(red.events("error"), []);
  });

  await scenario("requests of several workers add up, also across a restart", async () => {
    const flows = buildFlows();
    const control = (id, mode) => ({ id, type: "msg-queue control", z: tab, queue: "shared-queue", countType: "num", count: "1", mode, wires: [] });
    flows.push(
      button("shared-store", "shared-queue", "job"),
      { id: "shared-queue", type: "msg-queue", z: tab, wires: [["shared-output"]] },
      observer("shared-output", '{t:"shared", payload:msg.payload}'),
      button("worker-1", "worker-1-next", "done"),
      control("worker-1-next", "add"),
      button("worker-2", "worker-2-next", "done"),
      control("worker-2-next", "add"),
      button("operator", "operator-set", "go"),
      control("operator-set", "set"),
      { id: "shared-status", type: "status", z: tab, scope: ["shared-queue"], wires: [["observe-shared-status"]] },
      observer("observe-shared-status", '{t:"shared-status", queued:msg.status.queued, remaining:msg.status.remaining}')
    );
    await red.deploy(flows);
    const numbers = (queued, remaining) =>
      waitFor(`${queued} queued, ${remaining} remaining`, () => {
        const last = red.events("shared-status").at(-1);
        return last && last.queued === queued && last.remaining === remaining;
      });
    red.forget();
    // Both ask while the queue is empty.
    await inject(red, "worker-1");
    await inject(red, "worker-2");
    await numbers(0, 2);
    await red.stop();
    red.forget();
    await red.start();
    await numbers(0, 2);
    await inject(red, "worker-1");
    await numbers(0, 3);
    for (const payload of ["A", "B", "C", "D"]) {
      await inject(red, "shared-store", payload);
    }
    await numbers(1, 0);
    assert.deepEqual(red.events("shared").map((event) => event.payload), ["A", "B", "C"]);
    await inject(red, "operator");
    await numbers(0, 0);
    await inject(red, "worker-1");
    await inject(red, "operator");
    await numbers(0, 1);
    assert.deepEqual(red.events("error"), []);
  });

  await scenario("the installed one-at-a-time example keeps work serial across restart", async () => {
    const file = path.join(red.userDir, "node_modules", pkg, "examples", "02-one-at-a-time.json");
    const example = JSON.parse(fs.readFileSync(file, "utf8"));
    const queue = example.find((node) => node.type === "msg-queue");
    const worker = example.find((node) => node.type === "delay");
    const submit = example.find((node) => node.type === "inject" && node.wires[0].includes(queue.id));
    const start = example.find((node) => node.type === "inject" && node.payloadType === "num" && node.payload === "1");
    // Taps on existing wires observe the real worker and its feedback loop.
    queue.wires[0].push("observe-start");
    worker.wires[0].push("observe-finish");
    example.push(
      observer("observe-start", '{t:"job", stage:"start", payload:msg.payload}', queue.z),
      observer("observe-finish", '{t:"job", stage:"finish", payload:msg.payload}', queue.z),
      { id: "example-status", type: "status", z: queue.z, scope: [queue.id], wires: [["observe-example-status"]] },
      observer("observe-example-status", '{t:"example-status", text:msg.status.text}', queue.z)
    );
    await red.deploy(buildFlows().concat(example));
    const status = (text) => waitFor(text, () => red.events("example-status").at(-1)?.text === text);
    red.forget();
    await inject(red, submit.id, "manual");
    await status("1 queued");
    assert.deepEqual(red.events("job"), []);
    await inject(red, start.id);
    await waitFor("the manually started job to finish", () => red.events("job").some((event) => event.stage === "finish"));
    await status("passing next 1");
    assert.deepEqual(red.events("job").map((event) => event.stage), ["start", "finish"]);
    await red.stop();
    red.forget();
    await red.start();
    await inject(red, submit.id, "A");
    await inject(red, submit.id, "B");
    await waitFor("two finished jobs", () => red.events("job").length >= 4);
    assert.deepEqual(red.events("job").map((event) => `${event.stage} ${event.payload}`), [
      "start A", "finish A", "start B", "finish B",
    ]);
  });

  await red.deploy(buildFlows());
}

module.exports = { exerciseImportedFlows };
