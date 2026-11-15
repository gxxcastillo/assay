// The module specifiers a source file names, read with Bun's own transpiler scan rather than a pattern over
// the text: a pattern cannot tell a string such as "libs/*" from the start of a comment, and a wrong guess
// silently drops real imports from the vendored closure. The scan is blind to type-only imports and to
// `import(expression)`, so the first is handled by lowering `type` markers before scanning (the closure must
// still follow them, since the consumer type checks the snapshot) and the second is refused outright.

export interface ScannedImports {
  /** Every literal specifier: static imports, `export ... from`, `import("...")`, and `require("...")`. */
  readonly specifiers: readonly string[];
  /** Why the file's imports cannot be fully known; empty when they can. */
  readonly problems: readonly string[];
}

type Loader = "ts" | "tsx" | "js" | "jsx";

const transpilers = new Map<Loader, InstanceType<typeof Bun.Transpiler>>();

function transpilerFor(loader: Loader): InstanceType<typeof Bun.Transpiler> {
  let transpiler = transpilers.get(loader);
  if (transpiler === undefined) {
    transpiler = new Bun.Transpiler({ loader });
    transpilers.set(loader, transpiler);
  }
  return transpiler;
}

function loaderFor(file: string): Loader {
  if (file.endsWith(".tsx")) return "tsx";
  if (file.endsWith(".jsx")) return "jsx";
  if (/\.[cm]?js$/.test(file)) return "js";
  return "ts";
}

// `import type`, `export type { } from`, and `{ type A }` all name modules TypeScript still needs. Dropping the
// `type` word only edits text, never a quote or comment delimiter, so doing it with patterns is safe.
function lowerTypeMarkers(source: string): string {
  return source
    .replace(/^#!.*/, "") // the scanner rejects a hashbang line that the transpiler accepts
    .replace(/\bimport\s+type\s+(?=[*{]|[\w$]+\s*(?:,|from\b))/g, "import ")
    .replace(/\bexport\s+type\s+(?=[*{])/g, "export ")
    .replace(
      /\b(import|export)(\s*)\{([^{}]*)\}/g,
      (_all, keyword: string, space: string, names: string) =>
        `${keyword}${space}{${names.replace(/\btype\s+(?!as\s+[\w$]+\s*[,}])(?=[\w$"'])/g, "")}}`,
    );
}

// A call to `import(`, not a method named import and not a property access.
const DYNAMIC_IMPORT = /(?<![.\w$])import\s*\(/g;
const LITERAL_DYNAMIC_IMPORT = /^import\s*\(\s*(?:"[^"\\\n]*"|'[^'\\\n]*'|`[^`\\$\n]*`)\s*[,)]/;

export function scanImports(file: string, source: string): ScannedImports {
  const transpiler = transpilerFor(loaderFor(file));
  const lowered = lowerTypeMarkers(source);
  try {
    const specifiers = transpiler.scanImports(lowered).map((entry) => entry.path);
    // The transpiled text has no comments and uniform string quoting, so every remaining `import(` is code
    // (or, at worst, inside a string, which fails safe).
    const code = transpiler.transformSync(lowered);
    const problems: string[] = [];
    for (const match of code.matchAll(DYNAMIC_IMPORT)) {
      if (!LITERAL_DYNAMIC_IMPORT.test(code.slice(match.index))) {
        problems.push(
          `${file}: has a dynamic import whose specifier is not a string literal, so the vendored closure cannot be proven complete`,
        );
        break;
      }
    }
    return { specifiers, problems };
  } catch (error) {
    return {
      specifiers: [],
      problems: [
        `${file}: could not be scanned for imports (${error instanceof Error ? error.message : String(error)})`,
      ],
    };
  }
}
