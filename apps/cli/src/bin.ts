#!/usr/bin/env bun
import { main } from "./main";

// The command-line entry: hand the real process to `main` and exit with the code it returns.
process.exitCode = await main(process.argv.slice(2), {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
  env: process.env,
  cwd: process.cwd(),
  now: () => new Date(),
});
