import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

// Assay's code has no network path: nothing it ships opens a socket, makes an HTTP request, or
// starts a server. This reads the production sources (not the tests) for the modules and calls that
// would. It is a guard against adding a network dependency by accident, not a proof; the proof is
// that no command does anything but read files and a local database, which a reviewer can see.

const root = join(import.meta.dir, "..", "..", "..");
const NETWORK_MODULES = [
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dgram",
  "dns",
  "dns/promises",
  "ws",
  "undici",
  "node-fetch",
  "axios",
  "got",
];
const NETWORK_CALLS = [
  /\bfetch\s*\(/,
  /\bnew\s+WebSocket\b/,
  /\bBun\.(serve|connect|listen|udpSocket)\b/,
  /\bXMLHttpRequest\b/,
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (name === "node_modules") return [];
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.[cm]?[jt]s$/.test(name) ? [path] : [];
  });
}

const productionSources = [
  join(root, "apps", "cli", "src"),
  ...readdirSync(join(root, "libs")).map((lib) => join(root, "libs", lib, "src")),
].flatMap(sourceFiles);

/** The code of a file without whole-line comments, so prose that mentions a network does not count. */
const code = (path: string): string =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");

test("no production source imports a network module", () => {
  expect(productionSources.length).toBeGreaterThan(30);
  const offenders = productionSources.flatMap((path) =>
    [...code(path).matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g)]
      .map((match) => (match[1] ?? "").replace(/^node:/, ""))
      .filter((specifier) => NETWORK_MODULES.includes(specifier))
      .map((specifier) => `${path}: ${specifier}`),
  );
  expect(offenders).toEqual([]);
});

test("no production source makes a network call", () => {
  const offenders = productionSources.flatMap((path) =>
    NETWORK_CALLS.filter((call) => call.test(code(path))).map((call) => `${path}: ${call}`),
  );
  expect(offenders).toEqual([]);
});
