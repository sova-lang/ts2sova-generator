# ts2sova-generator

Generates Sova frontend interop bindings from TypeScript `.d.ts` declarations.
Sister project to [browserx-generator](../browserx-generator/) — same shape,
different source.

## Quick start

```bash
bun install

# Generate bindings for any npm package installed somewhere
bun run src/main.ts --lib dayjs --from /path/to/project --out ./out
```

The generator resolves `<lib>` via `node_modules` lookup (walking up from
`--from`), reads its `.d.ts` (via `package.json#types` / `package.json#typings`
/ `package.json#exports` / `index.d.ts` / `@types/<lib>` fallback), walks the
TypeScript Compiler AST, and writes one Sova source file with typed wrappers
plus `extern "<lib>" { ... }` blocks pointing at the real JS module.

CLI flags:

- `--lib <name>` — npm package name (required).
- `--from <dir>` — directory to start `node_modules` lookup from. Defaults to
  cwd.
- `--out <dir>` — where to write the generated `.sova` file. Defaults to `./out`.
- `--package <name>` — Sova package name to declare. Defaults to the lib name
  with non-alphanumeric chars stripped.
- `--js-import <module>` — module specifier for the emitted `extern` block.
  Defaults to the lib name.
- `--default` / `--no-default` — force default vs namespace import. Auto-
  detected from `export = X` / `export default` patterns when omitted.

## What gets emitted

For each top-level declaration in the lib's `.d.ts` (and every transitively
referenced declaration file via `<reference path="..." />`):

- **Interface declarations** → Sova `type` with `handle: any` field + typed
  getters/setters per property + typed methods per signature. Interface
  augmentations across files are **merged** — a `LoDashStatic` interface split
  across 14 files lands as one Sova type with all members.
- **Class declarations** → same shape; static methods become top-level
  `<TypeName><MethodName>` factory functions.
- **Function declarations** → top-level Sova `func`. TS overloads are emitted
  as multiple Sova funcs with the same name; Sova's overload resolution picks
  the best match per call site.
- **Enum declarations** → Sova `enum` (string-payload variant if all members
  are string-literal-initialized, otherwise numeric).
- **Type aliases** → Sova `using` when they resolve to a non-`any` type.
- **Top-level vars** → getter function `func name(): T { return __ts_var_name() }`.

JSDoc on every declaration is preserved as Sova `///` doc comments.

Type translation degrades gracefully:

| TypeScript                       | Sova                            |
| -------------------------------- | ------------------------------- |
| `string` / `number` / `boolean`  | `string` / `float` / `bool`     |
| `T[]` / `Array<T>`               | `[]T`                           |
| `Container<T>` (any generic ref) | `Container<T>` (retained)       |
| `function f<T, U>(x: T): U[]`    | `func f<T, U>(x: T): []U`       |
| `Record<K, V>` / `Map<K, V>`     | `map<K, V>`                     |
| `Promise<T>`                     | `T` + `async` flag on extern    |
| `T \| null \| undefined`         | `option<T>`                     |
| `T \| U` (heterogeneous)         | `any`                           |
| `Partial<T>` / `Required<T>` / `Readonly<T>` | `T` (passthrough)   |
| `Pick<T, K>` / `Omit<T, K>`      | `T` (best-effort passthrough)   |
| `Awaited<T>` / `NonNullable<T>`  | `T`                             |
| `Exclude<T, U>` / `Extract<T, U>`| `T`                             |
| `ReturnType<typeof f>`           | resolved return type (via checker)|
| template literal types (`` `${T}-${U}` ``) | `string`              |
| `ArrayBuffer` / `Uint8Array` / ... | typed wrapper (matches browserx) |
| `Date` / `RegExp` / `Function`   | `any` (no clean Sova equivalent)|
| conditional / mapped types       | `any` (genuinely undecidable)   |

## Module imports

The generator detects whether the lib uses `export = X` / `export default`
(default-importable) or named exports. The emitted `extern` block reflects
this:

```sova
extern default "dayjs" { ... }    // dayjs (default-export callable)
extern "lodash" { ... }           // namespace import for libs without a default
```

Extern bodies reference the imported module via `@mod` placeholder substitution
(Sova's `extern` machinery):

```sova
func __ts_fn_dayjs(date: any): Dayjs = "(date) => @mod(date)"
func __ts_var_VERSION(): string       = "() => @mod.VERSION"
```

## Known limitations

- **Conditional / mapped types** (`T extends U ? X : Y` / `{ [K in keyof T]: V }`)
  degrade to `any`. They're genuinely undecidable without instantiation
  context, so this is a hard limit, not deferred work.
- **CommonJS-only libs** that don't ship TS types and don't have a
  `@types/<lib>` package can't bind. There's no JSDoc-based fallback.

## Multi-file output

Each binding emits **one Sova file per source `.d.ts` file** the lib carries.
Lodash, for example, produces 13 files (`lodash.sova` + `lodash__common-array.sova` +
`lodash__common-collection.sova` + ...). All declare `package <lib>` so Sova
merges them at compile time.

Splits help LSP responsiveness on giant libs (three.js, pixi.js): hovering a
single symbol only loads its source-file bucket, not the whole 700 KB
monolith. The wrapper-method body of any single merged interface still lives
in one file (the file where the interface was first declared) — Sova's type
declarations are closed, so an augmented mega-interface like `LoDashStatic`
can't split further. The top-level static-surface funcs DO split per
augmenting source file, so the per-source files are typically small
(2-30 KB).

## Callable + static surface

Libraries like lodash declare a single value that's both **callable** and has
**static members**:

```ts
declare const _: _.LoDashStatic;
declare namespace _ {
    interface LoDashStatic {}
}
declare function _<T>(value: T): LoDashImplicitWrapper<T>;
```

`_(arr)` wraps for chaining; `_.map(arr, fn)`, `_.VERSION` access static
members. The generator detects this pattern (top-level `declare const X: T`
where `T` is an interface) and emits **both** surfaces:

- A **type wrapper** `LoDashStatic` with all the methods (the chain-style
  receiver). Access via `lodash.wrap()`.
- **Top-level Sova funcs** for every method + property on the static
  interface (the static-style access). `lodash.map(...)`, `lodash.VERSION()`.

So both `lodash.wrap().chunk(arr, 3)` and `lodash.chunk(arr, 3)` work — the
second is usually what you want.

## Architecture (3 files)

- [`src/loader.ts`](src/loader.ts) — npm/types resolution + TS program creation.
  Walks `node_modules` upward, picks the `.d.ts` entry, builds a TS Program
  with the bundler module resolution mode.
- [`src/types.ts`](src/types.ts) — TS type → Sova type translation. Handles
  primitives, arrays, records, options, callables, generic references (with
  inference for Promise/Array/Record/Map/Set/Partial/etc.), buffer types,
  Sova-keyword sanitization.
- [`src/emit.ts`](src/emit.ts) — walks source files, merges interface
  augmentations across files, emits Sova source per declaration.
