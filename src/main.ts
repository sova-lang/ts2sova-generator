import ts from "typescript";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadLib } from "./loader";
import { emitLib } from "./emit";

type CliArgs = {
  libName: string;
  searchFrom: string;
  out: string;
  packageName: string;
  jsImportName: string;
  defaultImport: boolean | null;
};

function parseArgs(argv: string[]): CliArgs {
  let libName = "";
  let searchFrom = process.cwd();
  let out = "./out";
  let packageName = "";
  let jsImportName = "";
  let defaultImport: boolean | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--lib" && i + 1 < argv.length) libName = argv[++i]!;
    else if (arg === "--from" && i + 1 < argv.length) searchFrom = argv[++i]!;
    else if (arg === "--out" && i + 1 < argv.length) out = argv[++i]!;
    else if (arg === "--package" && i + 1 < argv.length) packageName = argv[++i]!;
    else if (arg === "--js-import" && i + 1 < argv.length) jsImportName = argv[++i]!;
    else if (arg === "--default") defaultImport = true;
    else if (arg === "--no-default") defaultImport = false;
    else if (!arg.startsWith("--") && libName === "") libName = arg;
  }
  if (!libName) {
    console.error("usage: ts2sova-generator --lib <name> [--from <searchDir>] [--out <dir>] [--package <name>] [--js-import <module>] [--default|--no-default]");
    process.exit(1);
  }
  if (!packageName) packageName = libName.replace(/[^a-zA-Z0-9]/g, "");
  if (!jsImportName) jsImportName = libName;
  return { libName, searchFrom: resolve(searchFrom), out: resolve(out), packageName, jsImportName, defaultImport };
}

const args = parseArgs(Bun.argv.slice(2));

console.log(`ts2sova-generator: lib=${args.libName} from=${args.searchFrom}`);
const lib = loadLib(args.libName, args.searchFrom);
console.log(`  resolved ${args.libName} → ${lib.dtsPath}`);

const detected = detectExportShape(lib.rootFile);
const useDefault = args.defaultImport ?? detected.hasDefaultOrExportEquals;
const callable = detected.callableExportName;
const staticSurface = detected.staticSurfaceType;
console.log(`  default-import=${useDefault} callable=${callable ?? "(none)"} static-surface=${staticSurface ?? "(none)"}`);

const files = emitLib(lib.rootFile, lib.program, {
  libName: args.libName,
  packageName: args.packageName,
  jsImportName: args.jsImportName,
  defaultImport: useDefault,
  callableName: callable,
  staticSurfaceType: staticSurface,
});

function detectExportShape(sf: ts.SourceFile): { hasDefaultOrExportEquals: boolean; callableExportName: string | undefined; staticSurfaceType: string | undefined } {
  let hasDefaultOrExportEquals = false;
  let callableExportName: string | undefined;
  let staticSurfaceType: string | undefined;
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt)) {
      hasDefaultOrExportEquals = true;
      if (ts.isIdentifier(stmt.expression)) callableExportName = stmt.expression.text;
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
      hasDefaultOrExportEquals = true;
      callableExportName = stmt.name.text;
    }
  }
  if (callableExportName) {
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || decl.name.text !== callableExportName) continue;
          if (decl.type && ts.isTypeReferenceNode(decl.type) && ts.isIdentifier(decl.type.typeName)) {
            staticSurfaceType = decl.type.typeName.text;
          } else if (decl.type && ts.isTypeReferenceNode(decl.type) && ts.isQualifiedName(decl.type.typeName)) {
            staticSurfaceType = decl.type.typeName.right.text;
          }
        }
      }
    }
  }
  return { hasDefaultOrExportEquals, callableExportName, staticSurfaceType };
}

if (!existsSync(args.out)) {
  mkdirSync(args.out, { recursive: true });
}
for (const f of files) {
  const fullPath = join(args.out, f.path);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, f.content);
  console.log(`  wrote ${fullPath} (${f.content.length} bytes)`);
}
