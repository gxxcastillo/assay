// A stand-in for an application that keeps a WAL database open, driven by the test that reads it. It opens
// `items.db` in the given directory, prints `ready`, and then, for each line on stdin
// (`rows <count> <passive|truncate>`), appends that many rows, checkpoints, and prints `done`. Which rows
// exist after a `done` is therefore fixed by the test, not by how fast this process runs.
// Usage: bun writer.ts <directory>

import { appendItem, openStore } from "./fixtures";

const [directory] = process.argv.slice(2);
if (directory === undefined) throw new Error("usage: writer.ts <directory>");

const db = openStore(directory);
console.log("ready");
let appended = 0;

async function* stdinLines(): AsyncGenerator<string> {
  let buffered = "";
  for await (const chunk of Bun.stdin.stream().pipeThrough(new TextDecoderStream())) {
    buffered += chunk;
    for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n")) {
      yield buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
    }
  }
}

for await (const line of stdinLines()) {
  const [command, count, checkpoint] = line.trim().split(" ");
  if (command !== "rows") throw new Error(`unknown command ${line}`);
  for (let i = 0; i < Number(count); i++) {
    appendItem(db);
    appended++;
    if (checkpoint === "passive" && appended % 3 === 0) db.run("pragma wal_checkpoint(PASSIVE)");
    await Bun.sleep(1);
  }
  // A truncating checkpoint empties the WAL, so the next commit starts a new one with fresh salts and the
  // old file is overwritten in place.
  if (checkpoint === "truncate") db.run("pragma wal_checkpoint(TRUNCATE)");
  console.log("done");
}
db.close();
