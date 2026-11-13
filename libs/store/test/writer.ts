// Child process for the concurrent-writers test: opens the store at the given path and imports
// distinct units plus one shared unit, many times. Prints "ok" when every import succeeded.
import { openStore } from "../src/index";
import { unit } from "./fixtures";

const [path, writer, countText] = process.argv.slice(2);
if (path === undefined || writer === undefined || countText === undefined) {
  throw new Error("usage: writer.ts <store path> <writer id> <count>");
}

const store = openStore({ project: "demo", path, busyTimeoutMs: 30_000 });
for (let i = 0; i < Number(countText); i++) {
  store.importRecords(unit({ runId: `writer-${writer}-run-${i}` }).records);
  store.importRecords(unit({ runId: "shared-run" }).records);
}
store.close();
console.log("ok");
