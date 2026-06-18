import ts from "typescript";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, resolve, isAbsolute } from "node:path";

export type LoadedLib = {
  libName: string;
  dtsPath: string;
  program: ts.Program;
  checker: ts.TypeChecker;
  rootFile: ts.SourceFile;
};

export type LibResolveResult = {
  libName: string;
  pkgRoot: string;
  dtsPath: string;
};

export function resolveLib(libName: string, searchFrom: string): LibResolveResult {
  const pkgRoot = findPackageDir(libName, searchFrom);
  if (!pkgRoot) {
    throw new Error(`cannot locate package "${libName}" in node_modules under ${searchFrom}`);
  }
  const dtsPath = findDtsEntry(libName, pkgRoot, searchFrom);
  if (!dtsPath) {
    throw new Error(`no .d.ts entry found for "${libName}" (looked in ${pkgRoot} and @types fallback)`);
  }
  return { libName, pkgRoot, dtsPath };
}

export function loadLib(libName: string, searchFrom: string): LoadedLib {
  const { dtsPath } = resolveLib(libName, searchFrom);
  return loadLibFromPath(libName, dtsPath);
}

export function loadLibFromPath(libName: string, dtsPath: string): LoadedLib {
  const program = ts.createProgram({
    rootNames: [dtsPath],
    options: {
      target: ts.ScriptTarget.Latest,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: false,
      skipLibCheck: true,
      noResolve: false,
      declaration: true,
      allowJs: false,
      types: [],
      lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
    },
  });
  const checker = program.getTypeChecker();
  const rootFile = program.getSourceFile(dtsPath);
  if (!rootFile) {
    throw new Error(`failed to parse ${dtsPath}`);
  }
  return { libName, dtsPath, program, checker, rootFile };
}

function findPackageDir(libName: string, searchFrom: string): string | undefined {
  let dir = isAbsolute(searchFrom) ? searchFrom : resolve(searchFrom);
  while (true) {
    const candidate = join(dir, "node_modules", libName);
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function findDtsEntry(libName: string, pkgRoot: string, searchFrom: string): string | undefined {
  const pkgJsonPath = join(pkgRoot, "package.json");
  if (existsSync(pkgJsonPath)) {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    const fromField = pkg.types || pkg.typings;
    if (typeof fromField === "string") {
      const resolved = join(pkgRoot, fromField);
      if (existsSync(resolved)) return resolved;
      const withExt = resolved.endsWith(".d.ts") ? resolved : resolved + ".d.ts";
      if (existsSync(withExt)) return withExt;
    }
    if (pkg.exports && typeof pkg.exports === "object") {
      const fromExports = pickDtsFromExports(pkg.exports);
      if (fromExports) {
        const resolved = join(pkgRoot, fromExports);
        if (existsSync(resolved)) return resolved;
      }
    }
  }

  const indexDts = join(pkgRoot, "index.d.ts");
  if (existsSync(indexDts)) return indexDts;

  const typesPkg = findPackageDir(typesFallbackName(libName), searchFrom);
  if (typesPkg) {
    const typesIndex = join(typesPkg, "index.d.ts");
    if (existsSync(typesIndex)) return typesIndex;
  }

  return undefined;
}

function pickDtsFromExports(exp: unknown): string | undefined {
  if (typeof exp === "string") {
    if (exp.endsWith(".d.ts")) return exp;
    return undefined;
  }
  if (typeof exp !== "object" || exp === null) return undefined;
  const obj = exp as Record<string, unknown>;
  const candidates = [obj["."] ?? obj];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.endsWith(".d.ts")) return cand;
    if (typeof cand === "object" && cand !== null) {
      const inner = cand as Record<string, unknown>;
      for (const key of ["types", "typings", "import", "require", "default"]) {
        const v = inner[key];
        if (typeof v === "string" && v.endsWith(".d.ts")) return v;
        if (typeof v === "object" && v !== null) {
          const subTypes = (v as Record<string, unknown>).types;
          if (typeof subTypes === "string" && subTypes.endsWith(".d.ts")) return subTypes;
        }
      }
    }
  }
  return undefined;
}

function typesFallbackName(libName: string): string {
  if (libName.startsWith("@")) {
    const [scope, name] = libName.slice(1).split("/", 2);
    return `@types/${scope}__${name}`;
  }
  return `@types/${libName}`;
}

export function listDtsFiles(rootDir: string): string[] {
  const out: string[] = [];
  if (!existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        stack.push(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".d.ts")) {
        out.push(join(dir, entry.name));
      }
    }
  }
  return out;
}
