import ts from "typescript";
import { sovaIdent, translateType, entityNameToString, isVoidReturn, type MapperContext, type SovaTypeMapping } from "./types";

export type EmitOptions = {
  libName: string;
  packageName: string;
  jsImportName: string;
  defaultImport: boolean;
  callableName?: string;
  staticSurfaceType?: string;
};

export type EmitResult = {
  path: string;
  content: string;
};

export function emitLib(rootFile: ts.SourceFile, program: ts.Program, opts: EmitOptions): EmitResult[] {
  const sourceFiles = collectSourceFiles(rootFile, program);
  const ctx = buildContextMulti(sourceFiles, program);

  const buckets = new Map<string, { lines: string[]; staticLines: string[]; externLines: string[] }>();
  const bucketOrder: string[] = [];
  const bucketOf = (sf: ts.SourceFile): string => {
    const base = sourceFileBucket(sf, rootFile);
    if (!buckets.has(base)) {
      buckets.set(base, { lines: [], staticLines: [], externLines: [] });
      bucketOrder.push(base);
    }
    return base;
  };

  const seenNames = new Set<string>();
  const interfaceGroups = collectInterfaceGroups(sourceFiles);
  const interfacePrimary = collectInterfacePrimarySource(sourceFiles);
  const handledInterfaces = new Set<string>();

  const emitToBucket = (bucket: string, stmt: ts.Statement) => {
    const b = buckets.get(bucket)!;
    if (ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text;
      if (handledInterfaces.has(name)) return;
      handledInterfaces.add(name);
      const primarySource = interfacePrimary.get(name);
      const primaryBucket = primarySource ? sourceFileBucket(primarySource, rootFile) : bucket;
      if (!buckets.has(primaryBucket)) {
        buckets.set(primaryBucket, { lines: [], staticLines: [], externLines: [] });
        bucketOrder.push(primaryBucket);
      }
      const pb = buckets.get(primaryBucket)!;
      const staticBucketResolver = (sf: ts.SourceFile) => {
        const sb = sourceFileBucket(sf, rootFile);
        if (!buckets.has(sb)) {
          buckets.set(sb, { lines: [], staticLines: [], externLines: [] });
          bucketOrder.push(sb);
        }
        const b = buckets.get(sb)!;
        return { lines: b.staticLines, externLines: b.externLines };
      };
      emitMergedInterface(name, interfaceGroups.get(name)!, ctx, opts, pb.lines, pb.externLines, seenNames, staticBucketResolver);
      return;
    }
    if (ts.isModuleDeclaration(stmt) && stmt.body && ts.isModuleBlock(stmt.body)) {
      for (const inner of stmt.body.statements) emitToBucket(bucket, inner);
      return;
    }
    emitStatement(stmt, ctx, opts, b.lines, b.externLines, seenNames);
  };

  for (const sf of sourceFiles) {
    const bucket = bucketOf(sf);
    for (const stmt of sf.statements) emitToBucket(bucket, stmt);
  }

  const out: EmitResult[] = [];
  for (const bucket of bucketOrder) {
    const b = buckets.get(bucket)!;
    if (b.lines.length === 0 && b.staticLines.length === 0 && b.externLines.length === 0) continue;
    const header: string[] = [`package ${opts.packageName} on frontend`, ``];
    const body = header.concat(b.lines, b.staticLines);
    if (b.externLines.length > 0) {
      body.push(``);
      const defaultKw = opts.defaultImport ? "default " : "";
      body.push(`extern ${defaultKw}"${opts.jsImportName}" {`);
      for (const ln of b.externLines) body.push("    " + ln);
      body.push(`}`);
    }
    const fileName = bucket === "" ? `${opts.libName}.sova` : `${opts.libName}__${bucket}.sova`;
    out.push({ path: fileName, content: body.join("\n") + "\n" });
  }
  if (out.length === 0) {
    out.push({ path: `${opts.libName}.sova`, content: `package ${opts.packageName} on frontend\n` });
  }
  return out;
}

// sourceFileBucket maps a TS source file to a short slug used as the Sova filename suffix. Root file → "" (becomes `<lib>.sova`); everything else → relative-path-with-slashes-replaced-by-dashes, basename only (`common/array.d.ts` → "common-array").
function sourceFileBucket(sf: ts.SourceFile, rootFile: ts.SourceFile): string {
  if (sf.fileName === rootFile.fileName) return "";
  const rootDir = dirOf(rootFile.fileName);
  let rel = sf.fileName.startsWith(rootDir) ? sf.fileName.slice(rootDir.length) : sf.fileName;
  rel = rel.replace(/\.d\.ts$/, "").replace(/^\/+/, "");
  rel = rel.replace(/[\/\\]/g, "-").replace(/[^A-Za-z0-9_-]/g, "_");
  return rel || "misc";
}

// collectInterfacePrimarySource maps each interface name to the FIRST source file that declared it. Used so that merged interface emit (which pulls augmentations from many files) lands in one consistent Sova file.
function collectInterfacePrimarySource(sourceFiles: ts.SourceFile[]): Map<string, ts.SourceFile> {
  const out = new Map<string, ts.SourceFile>();
  function visit(sf: ts.SourceFile, stmts: readonly ts.Statement[]) {
    for (const s of stmts) {
      if (ts.isInterfaceDeclaration(s)) {
        if (!out.has(s.name.text)) out.set(s.name.text, sf);
      } else if (ts.isModuleDeclaration(s) && s.body && ts.isModuleBlock(s.body)) {
        visit(sf, s.body.statements);
      }
    }
  }
  for (const sf of sourceFiles) visit(sf, sf.statements);
  return out;
}

function buildContext(rootFile: ts.SourceFile, program: ts.Program): MapperContext {
  return buildContextMulti([rootFile], program);
}

function buildContextMulti(sourceFiles: ts.SourceFile[], program: ts.Program): MapperContext {
  const wrappable = new Set<string>();
  const enums = new Set<string>();
  for (const sf of sourceFiles) {
    collectExportedShapes(sf, wrappable, enums);
  }
  return {
    checker: program.getTypeChecker(),
    wrappable,
    enums,
    visitedAliases: new Set(),
    typeParams: new Set(),
  };
}

function withTypeParams<T>(ctx: MapperContext, params: ReadonlyArray<ts.TypeParameterDeclaration> | undefined, body: (ctx: MapperContext) => T): T {
  if (!params || params.length === 0) return body(ctx);
  const scoped: MapperContext = { ...ctx, typeParams: new Set(ctx.typeParams) };
  for (const p of params) scoped.typeParams.add(p.name.text);
  return body(scoped);
}

function emitTypeParamsSig(params: ReadonlyArray<ts.TypeParameterDeclaration> | undefined): string {
  if (!params || params.length === 0) return "";
  const names: string[] = [];
  for (const p of params) names.push(p.name.text);
  return `<${names.join(", ")}>`;
}

function collectSourceFiles(root: ts.SourceFile, program: ts.Program): ts.SourceFile[] {
  const rootDir = dirOf(root.fileName);
  const out: ts.SourceFile[] = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile && sf.fileName.startsWith(rootDir)) {
      out.push(sf);
    }
  }
  if (out.length === 0) out.push(root);
  return out;
}

function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(0, i + 1) : p;
}

function collectExportedShapes(sf: ts.SourceFile, wrappable: Set<string>, enums: Set<string>): void {
  ts.forEachChild(sf, (node) => {
    if (ts.isInterfaceDeclaration(node)) wrappable.add(node.name.text);
    else if (ts.isClassDeclaration(node) && node.name) wrappable.add(node.name.text);
    else if (ts.isEnumDeclaration(node)) enums.add(node.name.text);
    else if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
      for (const inner of node.body.statements) {
        if (ts.isInterfaceDeclaration(inner)) wrappable.add(inner.name.text);
        else if (ts.isClassDeclaration(inner) && inner.name) wrappable.add(inner.name.text);
        else if (ts.isEnumDeclaration(inner)) enums.add(inner.name.text);
      }
    }
  });
}

function emitStatement(
  stmt: ts.Statement,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  seenNames: Set<string>,
): void {
  if (ts.isInterfaceDeclaration(stmt)) {
    emitInterface(stmt, ctx, opts, lines, externLines, seenNames);
  } else if (ts.isClassDeclaration(stmt) && stmt.name) {
    emitClass(stmt, ctx, opts, lines, externLines, seenNames);
  } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    emitFunction(stmt, ctx, opts, lines, externLines, seenNames);
  } else if (ts.isEnumDeclaration(stmt)) {
    emitEnum(stmt, lines, seenNames);
  } else if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name)) {
        emitTopLevelVar(decl, ctx, opts, lines, externLines, seenNames);
      }
    }
  } else if (ts.isModuleDeclaration(stmt) && stmt.body && ts.isModuleBlock(stmt.body)) {
    for (const inner of stmt.body.statements) {
      emitStatement(inner, ctx, opts, lines, externLines, seenNames);
    }
  } else if (ts.isTypeAliasDeclaration(stmt)) {
    emitTypeAlias(stmt, ctx, lines, seenNames);
  }
}

function collectInterfaceGroups(sourceFiles: ts.SourceFile[]): Map<string, ts.InterfaceDeclaration[]> {
  const groups = new Map<string, ts.InterfaceDeclaration[]>();
  function visit(stmts: readonly ts.Statement[]) {
    for (const s of stmts) {
      if (ts.isInterfaceDeclaration(s)) {
        const arr = groups.get(s.name.text) ?? [];
        arr.push(s);
        groups.set(s.name.text, arr);
      } else if (ts.isModuleDeclaration(s) && s.body && ts.isModuleBlock(s.body)) {
        visit(s.body.statements);
      }
    }
  }
  for (const sf of sourceFiles) visit(sf.statements);
  return groups;
}

function emitMergedInterface(
  name: string,
  decls: ts.InterfaceDeclaration[],
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  seenNames: Set<string>,
  resolveStaticBuckets?: (sf: ts.SourceFile) => { lines: string[]; externLines: string[] },
): void {
  if (seenNames.has(`type:${name}`)) return;
  seenNames.add(`type:${name}`);

  const firstWithDoc = decls.find((d) => jsdocFor(d));
  const doc = firstWithDoc ? jsdocFor(firstWithDoc) : undefined;
  if (doc) lines.push(...formatDoc(doc));
  const typeParams = mergedTypeParams(decls);
  const typeSig = emitTypeParamsSig(typeParams);
  lines.push(`type ${name}${typeSig} {`);
  lines.push(`    handle: any = none`);
  lines.push(``);
  lines.push(`    new(handle: any) { this.handle = handle }`);

  const staticSurface = opts.staticSurfaceType === name;
  withTypeParams(ctx, typeParams, (innerCtx) => {
    const seenMembers = new Set<string>();
    const seenStaticFns = new Set<string>();
    for (const decl of decls) {
      const staticBuckets = resolveStaticBuckets ? resolveStaticBuckets(decl.getSourceFile()) : { lines, externLines };
      for (const member of decl.members) {
        if (!member.name || !ts.isIdentifier(member.name)) continue;
        const mname = member.name.text;
        if (ts.isPropertySignature(member)) {
          const key = `prop:${mname}`;
          if (seenMembers.has(key)) continue;
          seenMembers.add(key);
          emitPropertyOnType(name, mname, member.type, !!member.questionToken, member, innerCtx, opts, lines, externLines);
          if (staticSurface && !sovaIdent(mname).startsWith("set")) {
            const fnKey = `staticVar:${mname}`;
            if (!seenStaticFns.has(fnKey)) {
              seenStaticFns.add(fnKey);
              emitStaticPropertyAsTopLevel(mname, member.type, opts, staticBuckets.lines, staticBuckets.externLines, innerCtx);
            }
          }
        } else if (ts.isMethodSignature(member)) {
          const sigKey = methodSignatureKey(mname, member, innerCtx);
          if (seenMembers.has(sigKey)) continue;
          seenMembers.add(sigKey);
          emitMethodOnType(name, mname, member, innerCtx, opts, lines, externLines);
          if (staticSurface) {
            const fnSigKey = `staticFn:${methodSignatureKey(mname, member, innerCtx)}`;
            if (!seenStaticFns.has(fnSigKey)) {
              seenStaticFns.add(fnSigKey);
              emitStaticMethodAsTopLevel(mname, member, opts, staticBuckets.lines, staticBuckets.externLines, innerCtx);
            }
          }
        }
      }
    }
  });

  lines.push(`}`);
  lines.push(``);
}

// emitStaticMethodAsTopLevel surfaces a method declared on the lib's main static type as a top-level Sova function pointing at `@mod.<method>`. Lets users write `lodash.chunk(arr, 3)` instead of having to go through the wrap callable. The wrapper-method version still exists on the type for chain-style code.
function emitStaticMethodAsTopLevel(
  methodName: string,
  sig: ts.MethodSignature,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  ctx: MapperContext,
): void {
  const sovaName = sovaIdent(methodName);
  const externName = `__ts_static_${sovaName}`;
  const retInfo = translateType(sig.type, ctx);
  const isVoid = isVoidReturn(sig.type) || retInfo.sovaType === "";
  const params = sig.parameters.map((p, i) => paramTriple(p, i, ctx));
  const paramSig = params.map((p) => `${p.name}: ${p.sova}`).join(", ");
  const generics = emitTypeParamsSig(sig.typeParameters);

  lines.push(``);
  if (isVoid) {
    lines.push(`func ${sovaName}${generics}(${paramSig}) {`);
    lines.push(`    ${externName}(${params.map((p) => paramRef(p)).join(", ")})`);
    lines.push(`}`);
  } else if (retInfo.needsHandleWrap) {
    lines.push(`func ${sovaName}${generics}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`    return new ${retInfo.needsHandleWrap}(${externName}(${params.map((p) => paramRef(p)).join(", ")}))`);
    lines.push(`}`);
  } else {
    lines.push(`func ${sovaName}${generics}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`    return ${externName}(${params.map((p) => paramRef(p)).join(", ")})`);
    lines.push(`}`);
  }

  const jsArgs = params.map((p) => (p.needsHandleWrap ? `${p.name}.handle` : p.name)).join(", ");
  const externParams = params.map((p) => `${p.name}: ${externTypeOf(p)}`).join(", ");
  const externRet = isVoid ? "" : `: ${(retInfo.needsHandleWrap || typeRefersToTypeParam(retInfo.sovaType, ctx)) ? "any" : retInfo.sovaType}`;
  const asyncKw = retInfo.isAsync ? "async " : "";
  externLines.push(`${asyncKw}func ${externName}(${externParams})${externRet} = "(${params.map((p) => p.name).join(", ")}) => @mod.${methodName}(${jsArgs})"`);
}

function emitStaticPropertyAsTopLevel(
  propName: string,
  typeNode: ts.TypeNode | undefined,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  ctx: MapperContext,
): void {
  const sovaName = sovaIdent(propName);
  const externName = `__ts_static_get_${sovaName}`;
  const typ = translateType(typeNode, ctx);
  const sovaType = typ.sovaType || "any";
  if (sovaType === "") return;

  lines.push(``);
  if (typ.needsHandleWrap) {
    lines.push(`func ${sovaName}(): ${sovaType} {`);
    lines.push(`    return new ${typ.needsHandleWrap}(${externName}())`);
    lines.push(`}`);
  } else {
    lines.push(`func ${sovaName}(): ${sovaType} {`);
    lines.push(`    return ${externName}()`);
    lines.push(`}`);
  }
  const externRetType = typ.needsHandleWrap ? "any" : sovaType;
  externLines.push(`func ${externName}(): ${externRetType} = "() => @mod.${propName}"`);
}

function mergedTypeParams(decls: ts.InterfaceDeclaration[]): ReadonlyArray<ts.TypeParameterDeclaration> | undefined {
  for (const d of decls) {
    if (d.typeParameters && d.typeParameters.length > 0) return d.typeParameters;
  }
  return undefined;
}

function emitInterface(
  decl: ts.InterfaceDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  seenNames: Set<string>,
): void {
  emitMergedInterface(decl.name.text, [decl], ctx, opts, lines, externLines, seenNames);
}

function emitClass(
  decl: ts.ClassDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  seenNames: Set<string>,
): void {
  if (!decl.name) return;
  const name = decl.name.text;
  if (seenNames.has(`type:${name}`)) return;
  seenNames.add(`type:${name}`);

  const doc = jsdocFor(decl);
  if (doc) lines.push(...formatDoc(doc));
  const typeSig = emitTypeParamsSig(decl.typeParameters);
  lines.push(`type ${name}${typeSig} {`);
  lines.push(`    handle: any = none`);
  lines.push(``);
  lines.push(`    new(handle: any) { this.handle = handle }`);

  withTypeParams(ctx, decl.typeParameters, (innerCtx) => {
    for (const member of decl.members) {
      if (ts.isPropertyDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
        const isStatic = !!member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
        if (isStatic) continue;
        emitPropertyOnType(name, member.name.text, member.type, !!member.questionToken, member, innerCtx, opts, lines, externLines);
      } else if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
        const isStatic = !!member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
        if (isStatic) {
          emitStaticOnType(name, member.name.text, member, innerCtx, opts, lines, externLines);
        } else {
          emitMethodOnType(name, member.name.text, member, innerCtx, opts, lines, externLines);
        }
      }
    }
  });

  lines.push(`}`);
  lines.push(``);
}

function emitPropertyOnType(
  typeName: string,
  propName: string,
  typeNode: ts.TypeNode | undefined,
  isOptional: boolean,
  node: ts.Node,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
): void {
  const sovaName = sovaIdent(propName);
  let typ = translateType(typeNode, ctx);
  let sovaType = typ.sovaType || "any";
  if (isOptional && !sovaType.startsWith("option<")) {
    const inner = sovaType.endsWith(">") ? `${sovaType} ` : sovaType;
    sovaType = `option<${inner}>`;
  }
  if (typ.needsHandleWrap && sovaType.startsWith("option<")) {
    sovaType = "any";
    typ = { sovaType: "any" };
  }

  const getName = `__ts_${typeName}_get_${sovaName}`;
  const setName = `__ts_${typeName}_set_${sovaName}`;

  const doc = jsdocFor(node);
  lines.push(``);
  if (doc) for (const ln of formatDoc(doc, "    ")) lines.push(ln);

  if (typ.needsHandleWrap) {
    lines.push(`    func ${sovaName}(): ${sovaType} {`);
    lines.push(`        return new ${typ.needsHandleWrap}(${getName}(this.handle))`);
    lines.push(`    }`);
  } else {
    lines.push(`    func ${sovaName}(): ${sovaType} {`);
    lines.push(`        return ${getName}(this.handle)`);
    lines.push(`    }`);
  }

  lines.push(``);
  lines.push(`    func set${cap(sovaName)}(v: ${sovaType}) {`);
  lines.push(`        ${setName}(this.handle, ${typ.needsHandleWrap ? "v.handle" : "v"})`);
  lines.push(`    }`);

  const externParamType = typ.needsHandleWrap ? "any" : sovaType;
  const externRetType = typ.needsHandleWrap ? "any" : sovaType;
  externLines.push(`func ${getName}(h: any): ${externRetType} = "(h) => (h == null ? undefined : h.${propName})"`);
  externLines.push(`func ${setName}(h: any, v: ${externParamType}) = "(h, v) => { if (h != null) h.${propName} = v; }"`);
}

function emitMethodOnType(
  typeName: string,
  methodName: string,
  sig: ts.MethodSignature | ts.MethodDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
): void {
  withTypeParams(ctx, sig.typeParameters, (innerCtx) => {
    emitMethodOnTypeInner(typeName, methodName, sig, innerCtx, opts, lines, externLines);
  });
}

function emitMethodOnTypeInner(
  typeName: string,
  methodName: string,
  sig: ts.MethodSignature | ts.MethodDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
): void {
  const sovaName = sovaIdent(methodName);
  const methodGenerics = emitTypeParamsSig(sig.typeParameters);
  const externName = `__ts_${typeName}_${sovaName}`;
  const retInfo = translateType(sig.type, ctx);
  const isVoid = isVoidReturn(sig.type) || retInfo.sovaType === "";

  const params = sig.parameters.map((p, i) => paramTriple(p, i, ctx));
  const paramSig = params.map((p) => `${p.name}: ${p.sova}`).join(", ");

  const doc = jsdocFor(sig);
  lines.push(``);
  if (doc) for (const ln of formatDoc(doc, "    ")) lines.push(ln);

  if (isVoid) {
    lines.push(`    func ${sovaName}${methodGenerics}(${paramSig}) {`);
    lines.push(`        ${externName}(this.handle${params.length > 0 ? ", " + params.map((p) => paramRef(p)).join(", ") : ""})`);
    lines.push(`    }`);
  } else if (retInfo.needsHandleWrap) {
    lines.push(`    func ${sovaName}${methodGenerics}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`        return new ${retInfo.needsHandleWrap}(${externName}(this.handle${params.length > 0 ? ", " + params.map((p) => paramRef(p)).join(", ") : ""}))`);
    lines.push(`    }`);
  } else {
    lines.push(`    func ${sovaName}${methodGenerics}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`        return ${externName}(this.handle${params.length > 0 ? ", " + params.map((p) => paramRef(p)).join(", ") : ""})`);
    lines.push(`    }`);
  }

  const jsParams = ["h", ...params.map((p) => p.name)];
  const jsArgs = params.map((p) => (p.needsHandleWrap ? `${p.name}.handle` : p.name)).join(", ");
  const externParams = ["h: any", ...params.map((p) => `${p.name}: ${externTypeOf(p)}`)].join(", ");
  const externRet = isVoid ? "" : `: ${(retInfo.needsHandleWrap || typeRefersToTypeParam(retInfo.sovaType, ctx)) ? "any" : retInfo.sovaType}`;
  const asyncKw = retInfo.isAsync ? "async " : "";
  if (isVoid) {
    externLines.push(`${asyncKw}func ${externName}(${externParams})${externRet} = "(${jsParams.join(", ")}) => { if (h != null) h.${methodName}(${jsArgs}); }"`);
  } else {
    externLines.push(`${asyncKw}func ${externName}(${externParams})${externRet} = "(${jsParams.join(", ")}) => (h == null ? undefined : h.${methodName}(${jsArgs}))"`);
  }
}

function externTypeOf(p: ParamTriple): string {
  if (p.needsHandleWrap) return "any";
  if (p.usesTypeParam) return "any";
  return p.sova;
}

function emitStaticOnType(
  typeName: string,
  methodName: string,
  sig: ts.MethodDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
): void {
  const factoryName = typeName + cap(methodName);
  const externName = `__ts_${typeName}_static_${sovaIdent(methodName)}`;
  const retInfo = translateType(sig.type, ctx);
  const isVoid = isVoidReturn(sig.type) || retInfo.sovaType === "";
  const params = sig.parameters.map((p, i) => paramTriple(p, i, ctx));
  const paramSig = params.map((p) => `${p.name}: ${p.sova}`).join(", ");

  const doc = jsdocFor(sig);
  lines.push(``);
  if (doc) for (const ln of formatDoc(doc)) lines.push(ln);

  if (isVoid) {
    lines.push(`func ${factoryName}(${paramSig}) {`);
    lines.push(`    ${externName}(${params.map((p) => paramRef(p)).join(", ")})`);
    lines.push(`}`);
  } else if (retInfo.needsHandleWrap) {
    lines.push(`func ${factoryName}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`    return new ${retInfo.needsHandleWrap}(${externName}(${params.map((p) => paramRef(p)).join(", ")}))`);
    lines.push(`}`);
  } else {
    lines.push(`func ${factoryName}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`    return ${externName}(${params.map((p) => paramRef(p)).join(", ")})`);
    lines.push(`}`);
  }

  const jsArgs = params.map((p) => (p.needsHandleWrap ? `${p.name}.handle` : p.name)).join(", ");
  const externParams = params.map((p) => `${p.name}: ${externTypeOf(p)}`).join(", ");
  const externRet = isVoid ? "" : `: ${(retInfo.needsHandleWrap || typeRefersToTypeParam(retInfo.sovaType, ctx)) ? "any" : retInfo.sovaType}`;
  const asyncKw = retInfo.isAsync ? "async " : "";
  externLines.push(`${asyncKw}func ${externName}(${externParams})${externRet} = "(${params.map((p) => p.name).join(", ")}) => @mod.${typeName}.${methodName}(${jsArgs})"`);
}

function emitFunction(
  decl: ts.FunctionDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  seenNames: Set<string>,
): void {
  if (!decl.name) return;
  withTypeParams(ctx, decl.typeParameters, (innerCtx) => {
    emitFunctionInner(decl, innerCtx, opts, lines, externLines, seenNames);
  });
}

function emitFunctionInner(
  decl: ts.FunctionDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  seenNames: Set<string>,
): void {
  if (!decl.name) return;
  const name = decl.name.text;
  const sovaName = sovaIdent(name);
  const generics = emitTypeParamsSig(decl.typeParameters);
  const key = "fn:" + methodSignatureKey(sovaName, decl, ctx);
  if (seenNames.has(key)) return;
  seenNames.add(key);

  const externName = `__ts_fn_${sovaName}`;
  const retInfo = translateType(decl.type, ctx);
  const isVoid = isVoidReturn(decl.type) || retInfo.sovaType === "";
  const params = decl.parameters.map((p, i) => paramTriple(p, i, ctx));
  const paramSig = params.map((p) => `${p.name}: ${p.sova}`).join(", ");

  const doc = jsdocFor(decl);
  lines.push(``);
  if (doc) for (const ln of formatDoc(doc)) lines.push(ln);

  if (isVoid) {
    lines.push(`func ${sovaName}${generics}(${paramSig}) {`);
    lines.push(`    ${externName}(${params.map((p) => paramRef(p)).join(", ")})`);
    lines.push(`}`);
  } else if (retInfo.needsHandleWrap) {
    lines.push(`func ${sovaName}${generics}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`    return new ${retInfo.needsHandleWrap}(${externName}(${params.map((p) => paramRef(p)).join(", ")}))`);
    lines.push(`}`);
  } else {
    lines.push(`func ${sovaName}${generics}(${paramSig}): ${retInfo.sovaType} {`);
    lines.push(`    return ${externName}(${params.map((p) => paramRef(p)).join(", ")})`);
    lines.push(`}`);
  }

  const jsArgs = params.map((p) => (p.needsHandleWrap ? `${p.name}.handle` : p.name)).join(", ");
  const externParams = params.map((p) => `${p.name}: ${externTypeOf(p)}`).join(", ");
  const externRet = isVoid ? "" : `: ${(retInfo.needsHandleWrap || typeRefersToTypeParam(retInfo.sovaType, ctx)) ? "any" : retInfo.sovaType}`;
  const asyncKw = retInfo.isAsync ? "async " : "";
  const target = opts.defaultImport && opts.callableName === name ? "@mod" : `@mod.${name}`;
  externLines.push(`${asyncKw}func ${externName}(${externParams})${externRet} = "(${params.map((p) => p.name).join(", ")}) => ${target}(${jsArgs})"`);
}

function emitTopLevelVar(
  decl: ts.VariableDeclaration,
  ctx: MapperContext,
  opts: EmitOptions,
  lines: string[],
  externLines: string[],
  seenNames: Set<string>,
): void {
  if (!ts.isIdentifier(decl.name)) return;
  const name = decl.name.text;
  if (!decl.type) return;

  if (ts.isTypeReferenceNode(decl.type)) {
    const refName = entityNameToString(decl.type.typeName);
    if (ctx.wrappable.has(refName)) {
      return;
    }
  }

  const sovaName = sovaIdent(name);
  if (seenNames.has(`var:${sovaName}`)) return;
  seenNames.add(`var:${sovaName}`);
  const typ = translateType(decl.type, ctx);
  const sovaType = typ.sovaType || "any";
  if (sovaType === "") return;

  const externName = `__ts_var_${sovaName}`;
  const doc = jsdocFor(decl);
  lines.push(``);
  if (doc) for (const ln of formatDoc(doc)) lines.push(ln);
  lines.push(`func ${sovaName}(): ${sovaType} {`);
  lines.push(`    return ${externName}()`);
  lines.push(`}`);
  externLines.push(`func ${externName}(): ${sovaType} = "() => @mod.${name}"`);
}

function emitEnum(
  decl: ts.EnumDeclaration,
  lines: string[],
  seenNames: Set<string>,
): void {
  const name = decl.name.text;
  if (seenNames.has(`enum:${name}`)) return;
  seenNames.add(`enum:${name}`);

  const allStringInit = decl.members.every((m) => m.initializer && ts.isStringLiteral(m.initializer));
  if (allStringInit) {
    const doc = jsdocFor(decl);
    if (doc) lines.push(...formatDoc(doc));
    lines.push(`enum ${name}(value: string) {`);
    for (const m of decl.members) {
      if (!m.name || !ts.isIdentifier(m.name)) continue;
      const raw = (m.initializer as ts.StringLiteral).text;
      lines.push(`    ${m.name.text}(${JSON.stringify(raw)}),`);
    }
    lines.push(`}`);
    lines.push(``);
    return;
  }

  const doc = jsdocFor(decl);
  if (doc) lines.push(...formatDoc(doc));
  lines.push(`enum ${name} {`);
  for (const m of decl.members) {
    if (!m.name || !ts.isIdentifier(m.name)) continue;
    lines.push(`    ${m.name.text},`);
  }
  lines.push(`}`);
  lines.push(``);
}

function emitTypeAlias(
  decl: ts.TypeAliasDeclaration,
  ctx: MapperContext,
  lines: string[],
  seenNames: Set<string>,
): void {
  const name = decl.name.text;
  if (seenNames.has(`alias:${name}`)) return;
  seenNames.add(`alias:${name}`);
  const mapped = translateType(decl.type, ctx).sovaType;
  if (!mapped || mapped === "any") return;
  if (mapped === name) return;
  lines.push(`using ${name} = ${mapped}`);
  lines.push(``);
}

function methodSignatureKey(name: string, sig: ts.MethodSignature | ts.MethodDeclaration | ts.FunctionDeclaration, ctx: MapperContext): string {
  const parts: string[] = [];
  for (const p of sig.parameters) {
    const t = translateType(p.type, ctx).sovaType || "any";
    parts.push(t);
  }
  return `${name}(${parts.join(",")})`;
}

type ParamTriple = { name: string; sova: string; needsHandleWrap?: string; isOptional: boolean; usesTypeParam: boolean };

function paramTriple(p: ts.ParameterDeclaration, idx: number, ctx: MapperContext): ParamTriple {
  const name = ts.isIdentifier(p.name) ? sovaIdent(p.name.text) : `arg${idx}`;
  const mapping = translateType(p.type, ctx);
  let sova = mapping.sovaType || "any";
  let needsHandleWrap = mapping.needsHandleWrap;
  if (needsHandleWrap && sova.startsWith("option<")) {
    sova = "any";
    needsHandleWrap = undefined;
  }
  return {
    name,
    sova,
    needsHandleWrap,
    isOptional: !!p.questionToken,
    usesTypeParam: typeRefersToTypeParam(sova, ctx),
  };
}

function paramRef(p: ParamTriple): string {
  return p.needsHandleWrap ? `${p.name}.handle` : p.name;
}

function typeRefersToTypeParam(sovaType: string, ctx: MapperContext): boolean {
  if (ctx.typeParams.size === 0) return false;
  for (const tp of ctx.typeParams) {
    const re = new RegExp(`(^|[^A-Za-z0-9_])${tp}([^A-Za-z0-9_]|$)`);
    if (re.test(sovaType)) return true;
  }
  return false;
}

function jsdocFor(node: ts.Node): string | undefined {
  const ranges = ts.getLeadingCommentRanges(node.getSourceFile().getFullText(), node.getFullStart()) ?? [];
  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i]!;
    if (r.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const raw = node.getSourceFile().getFullText().slice(r.pos, r.end);
    if (!raw.startsWith("/**")) continue;
    return cleanJsdoc(raw);
  }
  return undefined;
}

function cleanJsdoc(raw: string): string {
  const inner = raw
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, "").trimEnd())
    .filter((line, i, arr) => !(line === "" && (i === 0 || i === arr.length - 1)));
  while (inner.length > 0 && inner[0] === "") inner.shift();
  while (inner.length > 0 && inner[inner.length - 1] === "") inner.pop();
  return inner.join("\n");
}

function formatDoc(doc: string, indent = ""): string[] {
  return doc.split("\n").map((l) => `${indent}/// ${l}`);
}

function cap(s: string): string {
  if (s.length === 0) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

