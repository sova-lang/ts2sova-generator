import ts from "typescript";

export type SovaTypeMapping = {
  sovaType: string;
  needsHandleWrap?: string;
  isAsync?: boolean;
};

export type MapperContext = {
  checker: ts.TypeChecker;
  wrappable: Set<string>;
  enums: Set<string>;
  visitedAliases: Set<string>;
  typeParams: Set<string>;
};

export function translateType(node: ts.TypeNode | undefined, ctx: MapperContext): SovaTypeMapping {
  if (!node) return { sovaType: "any" };

  if (ts.isParenthesizedTypeNode(node)) {
    return translateType(node.type, ctx);
  }

  if (node.kind === ts.SyntaxKind.AnyKeyword) return { sovaType: "any" };
  if (node.kind === ts.SyntaxKind.UnknownKeyword) return { sovaType: "any" };
  if (node.kind === ts.SyntaxKind.StringKeyword) return { sovaType: "string" };
  if (node.kind === ts.SyntaxKind.NumberKeyword) return { sovaType: "float" };
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return { sovaType: "bool" };
  if (node.kind === ts.SyntaxKind.VoidKeyword) return { sovaType: "" };
  if (node.kind === ts.SyntaxKind.NeverKeyword) return { sovaType: "" };
  if (node.kind === ts.SyntaxKind.UndefinedKeyword) return { sovaType: "" };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { sovaType: "any" };
  if (node.kind === ts.SyntaxKind.BigIntKeyword) return { sovaType: "int" };
  if (node.kind === ts.SyntaxKind.SymbolKeyword) return { sovaType: "any" };
  if (node.kind === ts.SyntaxKind.ObjectKeyword) return { sovaType: "any" };

  if (ts.isLiteralTypeNode(node)) {
    const lit = node.literal;
    if (lit.kind === ts.SyntaxKind.NullKeyword) return { sovaType: "any" };
    if (ts.isStringLiteral(lit)) return { sovaType: "string" };
    if (ts.isNumericLiteral(lit)) return { sovaType: "float" };
    if (lit.kind === ts.SyntaxKind.TrueKeyword || lit.kind === ts.SyntaxKind.FalseKeyword) {
      return { sovaType: "bool" };
    }
    return { sovaType: "any" };
  }

  if (ts.isArrayTypeNode(node)) {
    const inner = translateType(node.elementType, ctx);
    return { sovaType: `[]${inner.sovaType || "any"}` };
  }

  if (ts.isTupleTypeNode(node)) {
    return { sovaType: "any" };
  }

  if (ts.isUnionTypeNode(node)) {
    return collapseUnion(node, ctx);
  }

  if (ts.isIntersectionTypeNode(node)) {
    return { sovaType: "any" };
  }

  if (ts.isTypeReferenceNode(node)) {
    return translateTypeReference(node, ctx);
  }

  if (ts.isTypeLiteralNode(node)) {
    return { sovaType: "any" };
  }

  if (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) {
    return translateFunctionType(node, ctx);
  }

  if (ts.isTemplateLiteralTypeNode(node)) {
    return { sovaType: "string" };
  }

  if (ts.isIndexedAccessTypeNode(node)) {
    const objType = translateType(node.objectType, ctx);
    if (ts.isLiteralTypeNode(node.indexType) && ts.isStringLiteral(node.indexType.literal)) {
      void objType;
    }
    return { sovaType: "any" };
  }

  if (ts.isMappedTypeNode(node) || ts.isConditionalTypeNode(node)) {
    return { sovaType: "any" };
  }

  if (ts.isTypeOperatorNode(node)) {
    if (node.operator === ts.SyntaxKind.ReadonlyKeyword) {
      return translateType(node.type, ctx);
    }
    return { sovaType: "any" };
  }

  if (ts.isThisTypeNode(node)) {
    return { sovaType: "any" };
  }

  return { sovaType: "any" };
}

function translateTypeReference(node: ts.TypeReferenceNode, ctx: MapperContext): SovaTypeMapping {
  const name = entityNameToString(node.typeName);
  const args = node.typeArguments;

  if (ctx.typeParams.has(name) && (!args || args.length === 0)) {
    return { sovaType: name };
  }

  if (name === "Promise") {
    if (args && args.length === 1) {
      const inner = translateType(args[0]!, ctx);
      return { ...inner, isAsync: true };
    }
    return { sovaType: "any", isAsync: true };
  }

  if (name === "Array" || name === "ReadonlyArray") {
    if (args && args.length === 1) {
      const inner = translateType(args[0]!, ctx);
      return { sovaType: `[]${inner.sovaType || "any"}` };
    }
    return { sovaType: "[]any" };
  }

  if (name === "Record" || name === "Map" || name === "ReadonlyMap" || name === "WeakMap") {
    if (args && args.length === 2) {
      const k = translateType(args[0]!, ctx).sovaType || "string";
      const v = translateType(args[1]!, ctx).sovaType || "any";
      const padded = v.endsWith(">") ? `${v} ` : v;
      return { sovaType: `map<${k}, ${padded}>` };
    }
    return { sovaType: "map<string, any>" };
  }

  if (name === "Set" || name === "ReadonlySet" || name === "WeakSet") {
    if (args && args.length === 1) {
      const inner = translateType(args[0]!, ctx);
      return { sovaType: `[]${inner.sovaType || "any"}` };
    }
    return { sovaType: "[]any" };
  }

  if (name === "Partial" || name === "Required" || name === "Readonly" || name === "Mutable") {
    if (args && args.length === 1) {
      return translateType(args[0]!, ctx);
    }
    return { sovaType: "any" };
  }

  if (name === "NonNullable" || name === "Exclude" || name === "Extract") {
    if (args && args.length >= 1) {
      return translateType(args[0]!, ctx);
    }
    return { sovaType: "any" };
  }

  if (name === "Pick" || name === "Omit") {
    if (args && args.length >= 1) {
      return translateType(args[0]!, ctx);
    }
    return { sovaType: "any" };
  }

  if (name === "Awaited") {
    if (args && args.length === 1) {
      const inner = translateType(args[0]!, ctx);
      return { ...inner, isAsync: false };
    }
    return { sovaType: "any" };
  }

  if (name === "ReturnType") {
    if (args && args.length === 1 && ts.isTypeQueryNode(args[0]!)) {
      const sym = ctx.checker.getSymbolAtLocation(args[0]!.exprName);
      if (sym) {
        const decls = sym.getDeclarations() ?? [];
        for (const d of decls) {
          if ((ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isMethodSignature(d)) && d.type) {
            return translateType(d.type, ctx);
          }
        }
      }
    }
    return { sovaType: "any" };
  }

  if (name === "Parameters") {
    return { sovaType: "[]any" };
  }

  if (PRIMITIVE_TYPE_REFS.has(name)) {
    return { sovaType: PRIMITIVE_TYPE_REFS.get(name)! };
  }

  if (BUFFER_TYPES.has(name)) {
    return { sovaType: name, needsHandleWrap: name };
  }

  if (ctx.wrappable.has(name)) {
    const sig = withGenericArgs(name, args, ctx);
    return { sovaType: sig, needsHandleWrap: name };
  }

  if (ctx.enums.has(name)) {
    return { sovaType: name };
  }

  const tail = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
  if (tail !== name) {
    if (ctx.wrappable.has(tail)) {
      const sig = withGenericArgs(tail, args, ctx);
      return { sovaType: sig, needsHandleWrap: tail };
    }
    if (ctx.enums.has(tail)) return { sovaType: tail };
    if (BUFFER_TYPES.has(tail)) return { sovaType: tail, needsHandleWrap: tail };
  }

  return { sovaType: "any" };
}

function withGenericArgs(name: string, args: ts.NodeArray<ts.TypeNode> | undefined, ctx: MapperContext): string {
  if (!args || args.length === 0) return name;
  const parts = args.map((a) => translateType(a, ctx).sovaType || "any");
  const last = parts[parts.length - 1]!;
  if (last.endsWith(">")) parts[parts.length - 1] = last + " ";
  return `${name}<${parts.join(", ")}>`;
}

function translateFunctionType(node: ts.FunctionTypeNode | ts.ConstructorTypeNode, ctx: MapperContext): SovaTypeMapping {
  const params: string[] = [];
  node.parameters.forEach((p, i) => {
    const name = ts.isIdentifier(p.name) ? sovaIdent(p.name.text) : `arg${i}`;
    const sova = translateType(p.type, ctx).sovaType || "any";
    params.push(`${name}: ${sova}`);
  });
  const ret = translateType(node.type, ctx);
  const retSig = ret.sovaType ? `: ${ret.sovaType}` : "";
  return { sovaType: `func(${params.join(", ")})${retSig}` };
}

function collapseUnion(node: ts.UnionTypeNode, ctx: MapperContext): SovaTypeMapping {
  const members = node.types.map((t) => translateType(t, ctx));
  const nonNoop = members.filter((m) => m.sovaType !== "" && m.sovaType !== "any");
  const hasNullish = node.types.some((t) =>
    t.kind === ts.SyntaxKind.NullKeyword ||
    t.kind === ts.SyntaxKind.UndefinedKeyword ||
    (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
  );

  if (nonNoop.length === 0) {
    return { sovaType: "any" };
  }

  const allSame = nonNoop.every((m) => m.sovaType === nonNoop[0]!.sovaType);
  if (allSame) {
    const base = nonNoop[0]!;
    if (hasNullish) {
      const inner = base.sovaType.endsWith(">") ? `${base.sovaType} ` : base.sovaType;
      return { sovaType: `option<${inner}>`, needsHandleWrap: base.needsHandleWrap };
    }
    return base;
  }

  if (nonNoop.length === 1) {
    const base = nonNoop[0]!;
    if (hasNullish) {
      const inner = base.sovaType.endsWith(">") ? `${base.sovaType} ` : base.sovaType;
      return { sovaType: `option<${inner}>`, needsHandleWrap: base.needsHandleWrap };
    }
    return base;
  }

  const allLiteralStrings = node.types.every((t) =>
    ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal),
  );
  if (allLiteralStrings) return { sovaType: "string" };

  const allLiteralNumbers = node.types.every((t) =>
    ts.isLiteralTypeNode(t) && ts.isNumericLiteral(t.literal),
  );
  if (allLiteralNumbers) return { sovaType: "float" };

  return { sovaType: "any" };
}

export function entityNameToString(name: ts.EntityName): string {
  if (ts.isIdentifier(name)) return name.text;
  return entityNameToString(name.left) + "." + name.right.text;
}

export function isVoidReturn(node: ts.TypeNode | undefined): boolean {
  if (!node) return true;
  if (node.kind === ts.SyntaxKind.VoidKeyword) return true;
  if (node.kind === ts.SyntaxKind.UndefinedKeyword) return true;
  if (node.kind === ts.SyntaxKind.NeverKeyword) return true;
  if (ts.isTypeReferenceNode(node)) {
    const name = entityNameToString(node.typeName);
    if (name === "Promise" && node.typeArguments && node.typeArguments.length === 1) {
      return isVoidReturn(node.typeArguments[0]);
    }
  }
  return false;
}

const PRIMITIVE_TYPE_REFS = new Map<string, string>([
  ["String", "string"],
  ["Number", "float"],
  ["Boolean", "bool"],
  ["BigInt", "int"],
  ["Object", "any"],
  ["Function", "any"],
  ["Date", "any"],
  ["RegExp", "any"],
  ["Error", "any"],
]);

const BUFFER_TYPES = new Set([
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "BigInt64Array",
  "BigUint64Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
]);

const SOVA_KEYWORDS = new Set([
  "if", "else", "for", "while", "return", "guard", "break", "continue", "when", "in", "step",
  "let", "const", "func", "type", "enum", "interface", "mixin", "extern", "new", "package",
  "import", "on", "using", "synth", "emit", "async", "go", "defer", "select", "case", "default",
  "private", "shared", "implements", "with", "wire", "ruleset", "true", "false", "none",
  "frontend", "backend", "this", "test", "as", "tag", "group", "to", "where", "append", "op", "println", "len",
  "int", "float", "bool", "string", "char", "any", "byte", "map", "option", "chan",
  "arguments", "eval", "yield", "await", "static",
]);

export function sovaIdent(name: string): string {
  if (name === "_") return "wrap";
  let n = name;
  while (n.startsWith("_")) n = n.slice(1);
  if (n === "") n = "x";
  if (SOVA_KEYWORDS.has(n)) return n + "_";
  return n;
}
