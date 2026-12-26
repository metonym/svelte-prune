import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { analyzeScopes, type Binding, type Scopes } from "svelte-ast/scope";
import {
  type AST,
  type Expression,
  extractIdentifiers,
  type Identifier,
  isReference,
  locate,
  type Pattern,
  type VariableDeclarator,
  walk,
} from "svelte-ast/walk";

import { forEachNode, type Node, parse, parseModule } from "./ast";
import {
  createExportResolver,
  type Declaration,
  type Export,
  type ExportResolver,
} from "./exports";
import { libraryCheck } from "./file-checks";
import { SveltePruneError, type SveltePruneErrorCode } from "./util";

function markUnknown(
  model: ComponentModel,
  pattern: Pattern,
  reason: string,
): void {
  for (const { name } of extractIdentifiers(pattern)) {
    markNameUnknown(model, name, reason);
  }
}

function markNameUnknown(
  model: ComponentModel,
  name: string,
  reason: string,
): void {
  model.unknownNames.add(name);
  if (!model.unknownReasons.has(name)) model.unknownReasons.set(name, reason);
}

/** A top-level `function` declaration: some object, never re-bound. */
export const FUNCTION_DECLARATION = "function";

export type FunctionNode = Extract<
  Node,
  {
    type:
      "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression";
  }
>;

/**
 * A symbol key is a symbol here too, so it never equals a string key
 * (see `symbolKey`).
 */
export type ContextKey = string | symbol;

type Helper = { model: ComponentModel; fn: FunctionNode };

export type ComponentModel = {
  /** Path relative to the library's `srcDir`, e.g. `Button/Button.svelte`. */
  readonly key: string;
  readonly code: string;
  readonly ast: AST.Root;
  readonly scopes: Scopes;
  readonly props: Map<string, Expression | null>;
  /** Local name -> the name a parent passes it by (`class` for `className`). */
  readonly propNames: Map<string, string>;
  /** `<svelte:options customElement>`: any renderer can set its props. */
  readonly customElement: boolean;
  /** Top-level `let`/`const`, functions, and `$: x = …` declarations. */
  readonly declarations: Map<
    string,
    Expression | null | typeof FUNCTION_DECLARATION
  >;
  readonly functions: Map<string, FunctionNode>;
  /** The `$: x = …` assignments that define a declaration above. */
  readonly reactiveDeclarations: WeakSet<Node>;
  /** Top-level names written outside their declaration (handlers, `bind:`). */
  readonly unknownNames: Set<string>;
  readonly unknownReasons: Map<string, string>;
  /**
   * Names written only by `name = …` under `if`s in `$:`
   * (see `withGuardedWrites`).
   */
  readonly guardedWrites: Map<string, GuardedWrite[]>;
  /** Local binding -> library module key, for relative `.svelte` imports. */
  readonly componentImports: Map<string, string>;
  readonly otherImports: Set<string>;
  readonly packageImports: Map<string, string>;
  /**
   * Library objects with component members
   * (`import * as L`, `Object.assign`).
   */
  readonly memberImports: Map<string, Export>;
  /** Imported `export const NAME = "…"` strings, for context keys. */
  readonly importedStrings: Map<string, string>;
  /** Imported `const`s that hold a symbol, for context keys. */
  readonly importedSymbols: Map<string, () => symbol | undefined>;
  /** Imported functions of library `.js` modules, read when first called. */
  readonly importedHelpers: Map<string, () => Helper | undefined>;
  /** Local name -> `svelte/store` export. */
  readonly storeImports: Map<string, string>;
  readonly providedContexts: Set<ContextKey>;
  providesUnknownContext: boolean;
  /** Per `setContext` call: an object literal's properties, or `null`. */
  readonly contextObjects: Map<ContextKey, Array<ContextObject | null>>;
  /**
   * Context properties it may write or hand on (`"*"`: all);
   * see `readContextUse`.
   */
  readonly contextLeaks: Map<ContextKey, Set<string>>;
  readsUnknownContext: boolean;
  /**
   * Decides whether a literal a name holds stays known (see `Shape`).
   * `$$props.x` adds `"$$props.x"`, any other `$$props` use `"*"`,
   * both `full`.
   */
  readonly escapes: Map<string, Escape>;
  /** `rest` in `let { a, ...rest } = $props()`, unless reassigned. */
  restPropsName?: string | undefined;
};

/**
 * `full`: the value is mutated, aliased, passed on or has a method called.
 * `paths`: paths read from it (`["[]", "text"]` for `item.text`
 * in `{#each}`).
 */
type Escape = { full: boolean; readonly paths: string[][] };

type Guard = { readonly test: Expression; readonly holds: boolean };

export type GuardedWrite = {
  readonly guards: readonly Guard[];
  readonly value: Expression;
  readonly line: number;
};

/**
 * An object handed on only to `setContext`, and to `getContext(key)?.m(…)`
 * for each of `unlessProvided`: it stays put if nothing provides `key`.
 */
type ContextObject = {
  readonly properties: Map<string, MirroredStore | null>;
  readonly unlessProvided: readonly ContextKey[];
};

/**
 * A `writable` set only from `$:` and handed on only in a context object,
 * so it holds `initial` or one of `writes`. `readOnly`: handed on
 * as `readonly(s)`.
 */
export type MirroredStore = {
  readonly initial: Expression | null;
  readonly writes: readonly Expression[];
  readonly readOnly: boolean;
  /** The object's other properties that hold the same store. */
  readonly aliases: readonly string[];
};

// A component that renders the library's components in a way the
// analysis can't follow, so the build goes on unpruned.
export class UnsupportedComponentError extends SveltePruneError {
  constructor(message: string, options?: ErrorOptions) {
    const code: SveltePruneErrorCode = "SP_UNSUPPORTED_COMPONENT";
    super(code, message, options);
  }
}

const VALUE_RUNES = new Set(["$state", "$state.raw", "$derived"]);

function runeCall(
  model: ComponentModel,
  declarator: VariableDeclarator,
): { rune: string; argument: Expression | null } | undefined {
  const [id] = extractIdentifiers(declarator.id);
  const rune = id && model.scopes.bindingOf(id)?.rune;
  const { init } = declarator;
  if (!rune || init?.type !== "CallExpression") return undefined;
  const [first] = init.arguments;
  return {
    rune,
    argument: first && first.type !== "SpreadElement" ? first : null,
  };
}

const cache = new Map<
  string,
  { mtimeMs: number; checked: number; model: ComponentModel }
>();

/**
 * Cached by path and mtime, checked once per `libraryCheck`, so a library
 * edited under `--watch` reloads.
 */
export function loadComponentModel(src: string, key: string): ComponentModel {
  const file = path.join(src, key);
  const cached = cache.get(file);
  const check = libraryCheck();
  if (cached?.checked === check) return cached.model;
  const { mtimeMs } = statSync(file);
  if (cached?.mtimeMs === mtimeMs) {
    cached.checked = check;
    return cached.model;
  }
  const model = buildComponentModel(
    readFileSync(file, "utf8"),
    key,
    libraryResolver(src),
  );
  cache.set(file, { mtimeMs, checked: check, model });
  return model;
}

const exportResolvers = new Map<
  string,
  { checked: number; resolver: ExportResolver }
>();

function exportsUnder(src: string): ExportResolver {
  let cached = exportResolvers.get(src);
  const check = libraryCheck();
  if (cached?.checked !== check) {
    cached = { checked: check, resolver: createExportResolver(src) };
    exportResolvers.set(src, cached);
  }
  return cached.resolver;
}

function libraryResolver(src: string): ModuleImportResolver {
  return (from, source, name) => {
    const exported = exportsUnder(src).importOf(from, source, name);
    if (exported.kind === "component") return { component: exported.key };
    if (exported.kind === "members") return { members: exported };
    if (name === "*") return undefined;
    const symbol = () => {
      const declaration = exportsUnder(src).declarationOf(from, source, name);
      return declaration && exportedSymbolKey(declaration);
    };
    const module = scriptModule(src, from, source);
    if (!module) return { symbol, helper: () => undefined };
    const string = stringExport(src, module, name);
    return string !== undefined
      ? { string }
      : { symbol, helper: () => loadHelper(src, module, name) };
  };
}

function scriptModule(
  src: string,
  from: string,
  source: string,
): string | undefined {
  const joined = path.posix.join(path.posix.dirname(from), source);
  return [joined, `${joined}.js`].find(
    (candidate) =>
      candidate.endsWith(".js") && existsSync(path.join(src, candidate)),
  );
}

const scriptCache = new Map<
  string,
  { mtimeMs: number; checked: number; model: ComponentModel | undefined }
>();

/**
 * An importer may change any name a `.js` module exports, so those
 * all escape.
 */
export function loadScriptModel(
  src: string,
  key: string,
): ComponentModel | undefined {
  const file = path.join(src, key);
  const cached = scriptCache.get(file);
  const check = libraryCheck();
  if (cached?.checked === check) return cached.model;
  const { mtimeMs } = statSync(file);
  if (cached?.mtimeMs === mtimeMs) {
    cached.checked = check;
    return cached.model;
  }
  let model: ComponentModel | undefined;
  try {
    model = buildModuleModel(
      readFileSync(file, "utf8"),
      key,
      libraryResolver(src),
    );
    for (const statement of model.ast.module?.content.body ?? []) {
      if (statement.type !== "ExportNamedDeclaration") continue;
      const names = statement.declaration
        ? statement.declaration.type === "VariableDeclaration"
          ? statement.declaration.declarations.flatMap((declarator) =>
              extractIdentifiers(declarator.id),
            )
          : []
        : statement.specifiers.flatMap((specifier) =>
            specifier.local.type === "Identifier" ? [specifier.local] : [],
          );
      for (const { name } of names) {
        model.escapes.set(name, { full: true, paths: [] });
      }
    }
  } catch {
    model = undefined;
  }
  scriptCache.set(file, { mtimeMs, checked: check, model });
  return model;
}

function loadHelper(
  src: string,
  key: string,
  name: string,
): Helper | undefined {
  const model = loadScriptModel(src, key);
  // A function the module reassigns may not be the one declared.
  if (!model || model.unknownNames.has(name)) return undefined;
  for (const statement of model.ast.module?.content.body ?? []) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const { declaration } = statement;
    if (declaration?.type === "FunctionDeclaration") {
      if (declaration.id?.name === name) return { model, fn: declaration };
    } else if (
      declaration?.type === "VariableDeclaration" &&
      declaration.kind === "const"
    ) {
      for (const { id, init } of declaration.declarations) {
        if (
          id.type === "Identifier" &&
          id.name === name &&
          (init?.type === "ArrowFunctionExpression" ||
            init?.type === "FunctionExpression")
        ) {
          return { model, fn: init };
        }
      }
    }
  }
  return undefined;
}

/** `name` is `"*"` for a namespace import. */
type ModuleImportResolver = (
  from: string,
  source: string,
  name: string,
) =>
  | { component: string }
  | { members: Export }
  | { string: string }
  | { symbol: () => symbol | undefined; helper: () => Helper | undefined }
  | undefined;

/**
 * Only a lone-line `export const name = "…"`, declared once;
 * no re-exports.
 */
function stringExport(
  src: string,
  module: string,
  name: string,
): string | undefined {
  const code = readFileSync(path.join(src, module), "utf8");
  const declaration = new RegExp(
    `^export const ${name.replaceAll("$", "\\$")} = (["'])([^"'\\\\\\n]*)\\1;?[ \\t]*$`,
    "gm",
  );
  const matches = [...code.matchAll(declaration)];
  return matches.length === 1 ? matches[0]?.[2] : undefined;
}

/**
 * A `.js` or `.ts` module, modeled as a component with only
 * `<script module>`: its offsets are the file's own.
 */
export function buildModuleModel(
  code: string,
  key: string,
  resolveImport?: ModuleImportResolver,
  typescript = false,
): ComponentModel {
  const content = parseModule(code, { typescript, comments: false });
  const ast: AST.Root = {
    type: "Root",
    start: 0,
    end: code.length,
    options: null,
    fragment: { type: "Fragment", nodes: [] },
    css: null,
    module: {
      type: "Script",
      start: 0,
      end: code.length,
      context: "module",
      content,
      attributes: [],
    },
    comments: [],
    js: [],
  };
  return buildComponentModel(code, key, resolveImport, ast);
}

export function buildComponentModel(
  code: string,
  key: string,
  resolveImport: ModuleImportResolver = () => undefined,
  parsed?: AST.Root,
): ComponentModel {
  const ast = parsed ?? parse(code, { comments: false, css: false });
  const model: ComponentModel = {
    key,
    code,
    ast,
    scopes: analyzeScopes(ast),
    props: new Map(),
    propNames: new Map(),
    customElement:
      ast.options?.attributes.some(
        (attribute) => attribute.name === "customElement",
      ) ?? false,
    declarations: new Map(),
    functions: new Map(),
    reactiveDeclarations: new WeakSet(),
    unknownNames: new Set(),
    unknownReasons: new Map(),
    guardedWrites: new Map(),
    componentImports: new Map(),
    otherImports: new Set(),
    packageImports: new Map(),
    memberImports: new Map(),
    importedStrings: new Map(),
    importedSymbols: new Map(),
    importedHelpers: new Map(),
    storeImports: new Map(),
    providedContexts: new Set(),
    providesUnknownContext: false,
    contextObjects: new Map(),
    contextLeaks: new Map(),
    readsUnknownContext: false,
    escapes: findEscapes(ast),
  };

  /** Instance-script `let` names: a later `export { … }` can make them props. */
  const letDeclarations = new Set<string>();
  for (const script of [ast.module, ast.instance]) {
    if (!script) continue;
    const isInstance = script === ast.instance;
    for (const statement of script.content.body) {
      readTopLevelStatement(
        model,
        statement,
        isInstance,
        resolveImport,
        isInstance ? letDeclarations : undefined,
      );
    }
  }

  // `let a; export { a as b }` declares prop `b`; after `export let a`,
  // it renames prop `a` to `b` (Svelte 3–5 read only `b`).
  for (const statement of ast.instance?.content.body ?? []) {
    if (
      statement.type !== "ExportNamedDeclaration" ||
      statement.declaration ||
      statement.source
    ) {
      continue;
    }
    for (const { local, exported } of statement.specifiers) {
      if (local.type !== "Identifier") continue;
      if (!model.props.has(local.name)) {
        if (!letDeclarations.has(local.name)) continue;
        const init = model.declarations.get(local.name);
        model.declarations.delete(local.name);
        model.props.set(
          local.name,
          init === FUNCTION_DECLARATION ? null : (init ?? null),
        );
      }
      model.propNames.set(
        local.name,
        exported.type === "Identifier" ? exported.name : String(exported.value),
      );
    }
  }

  // Writing identifier -> the name it makes unknown
  // (`$count = 1`: `$count`).
  const writes = new Map<Identifier, string>();
  for (const binding of topLevelBindings(model.scopes)) {
    // `x` in `$: x = …` declares it, so it's no reference; it's a write
    // unless the model reads it as the definition (`reactiveDeclarations`).
    if (binding.kind === "reactive" && binding.node) {
      writes.set(binding.node, binding.name);
    }
    for (const reference of binding.references) {
      if (reference.writes || reference.mutates) {
        writes.set(
          reference.node,
          reference.store ? `$${binding.name}` : binding.name,
        );
      }
    }
  }
  /** A rest name written after its declaration is unusable. */
  const written = new Set<string>();
  const markWritten = (target: Node, reason: string) =>
    forEachNode(target, (node) => {
      const name = node.type === "Identifier" && writes.get(node);
      if (!name) return;
      writes.delete(node);
      markNameUnknown(model, name, reason);
      written.add(name);
    });
  const line = (offset: number) => locate(code, offset).line;
  const reactive = reactiveStatements(ast);
  forEachNode(ast, (node) => {
    switch (node.type) {
      case "AssignmentExpression": {
        const guards = reactive.get(node);
        if (model.reactiveDeclarations.has(node)) {
          // `$: x = …` defines `x` rather than writing it.
          forEachNode(node.left, (target) => {
            if (target.type === "Identifier") writes.delete(target);
          });
        } else if (
          guards?.length &&
          node.operator === "=" &&
          node.left.type === "Identifier" &&
          // `$store = …` sets a store other components may share.
          !node.left.name.startsWith("$") &&
          writes.get(node.left) === node.left.name
        ) {
          const { name } = node.left;
          writes.delete(node.left);
          const list = model.guardedWrites.get(name) ?? [];
          list.push({ guards, value: node.right, line: line(node.start) });
          model.guardedWrites.set(name, list);
        } else {
          markWritten(node.left, `is assigned at line ${line(node.start)}`);
        }
        break;
      }
      case "UpdateExpression":
        markWritten(node.argument, `is updated at line ${line(node.start)}`);
        break;
      case "BindDirective":
        markWritten(
          node.expression,
          `is bound with \`bind:\` at line ${line(node.start)}`,
        );
        break;
      case "CallExpression":
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "setContext"
        ) {
          const key = contextKey(node.arguments[0], model);
          if (key === undefined) model.providesUnknownContext = true;
          else model.providedContexts.add(key);
        }
        break;
    }
  });
  // Any other write, such as `for (x of xs)`.
  for (const [node, name] of writes) {
    markNameUnknown(model, name, `is assigned at line ${line(node.start)}`);
    written.add(name);
  }

  if (model.restPropsName && written.has(model.restPropsName)) {
    model.restPropsName = undefined;
  }

  readContextFlow(model, reactive);
  return model;
}

const CONTEXT_CALL = /\b(?:get|set)Context\b|\bgetAllContexts\b/;

function readContextFlow(
  model: ComponentModel,
  reactive: Map<Node, Guard[]>,
): void {
  const { ast, code } = model;
  if (!CONTEXT_CALL.test(code)) return;
  const parents = new Map<Node, Node | null>();
  walk(ast, {
    enter(node, parent) {
      parents.set(node, parent);
    },
  });
  const leak = (key: ContextKey, property: string) => {
    const leaked = model.contextLeaks.get(key) ?? new Set<string>();
    leaked.add(property);
    model.contextLeaks.set(key, leaked);
  };
  forEachNode(ast, (node) => {
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier") {
      return;
    }
    const [first, second] = node.arguments;
    if (node.callee.name === "getAllContexts") {
      model.readsUnknownContext = true;
    } else if (node.callee.name === "getContext") {
      const key = contextKey(first, model);
      if (key === undefined) model.readsUnknownContext = true;
      else readContextUse(model, node, key, parents, leak);
    } else if (node.callee.name === "setContext") {
      const key = contextKey(first, model);
      if (key === undefined) return;
      const objects = model.contextObjects.get(key) ?? [];
      objects.push(contextObject(model, second, parents, reactive));
      model.contextObjects.set(key, objects);
    }
  });
}

/**
 * An object literal inline or in a `const` nothing else uses, but
 * `getContext(key)?.m(…)`; else `null`.
 */
function contextObject(
  model: ComponentModel,
  node: Node | undefined,
  parents: Map<Node, Node | null>,
  reactive: Map<Node, Guard[]>,
): ContextObject | null {
  let object: Node | null | undefined = node;
  const unlessProvided: ContextKey[] = [];
  if (node?.type === "Identifier") {
    const constant = topLevelConstant(model, node);
    if (!constant) return null;
    for (const reference of constant.binding.references) {
      if (reference.node === node) continue;
      const key = optionalContextCall(model, reference.parent, reference.node);
      if (key === undefined) return null;
      unlessProvided.push(key);
    }
    object = constant.declarator.init;
  }
  if (object?.type !== "ObjectExpression") return null;
  const properties = new Map<string, MirroredStore | null>();
  const held: Array<{
    name: string;
    property: Extract<Node, { type: "Property" }>;
    store: { id: Identifier; wrapped: boolean } | undefined;
  }> = [];
  for (const property of object.properties) {
    if (property.type !== "Property" || property.kind !== "init") return null;
    const name = propertyName(property);
    if (name === undefined) return null;
    held.push({ name, property, store: heldStore(model, property.value) });
  }
  // Every place the object holds a store hands it on only to its readers.
  const holders = new Set<Node>(
    held.flatMap(({ property, store }) =>
      store ? [store.wrapped ? property.value : property] : [],
    ),
  );
  for (const { name, store } of held) {
    const mirrored =
      store && mirroredStore(model, store.id, holders, parents, reactive);
    if (!store || !mirrored) {
      properties.set(name, null);
      continue;
    }
    const aliases = held
      .filter(
        (other) =>
          other.name !== name && other.store?.id.name === store.id.name,
      )
      .map((other) => other.name);
    properties.set(name, { ...mirrored, readOnly: store.wrapped, aliases });
  }
  return { properties, unlessProvided };
}

/** `key` if `call` is `getContext(key)?.m(…, argument, …)`. */
function optionalContextCall(
  model: ComponentModel,
  call: Node,
  argument: Node,
): ContextKey | undefined {
  if (
    call.type !== "CallExpression" ||
    !call.arguments.some((a) => a === argument) ||
    call.callee.type !== "MemberExpression" ||
    !call.callee.optional ||
    call.callee.object.type !== "CallExpression"
  ) {
    return undefined;
  }
  const context = call.callee.object;
  return context.callee.type === "Identifier" &&
    context.callee.name === "getContext"
    ? contextKey(context.arguments[0], model)
    : undefined;
}

/** The store `value` names: `s`, or `readonly(s)` from `svelte/store`. */
function heldStore(
  model: ComponentModel,
  value: Node,
): { id: Identifier; wrapped: boolean } | undefined {
  if (value.type === "Identifier") return { id: value, wrapped: false };
  return value.type === "CallExpression" &&
    value.callee.type === "Identifier" &&
    model.storeImports.get(value.callee.name) === "readonly" &&
    value.arguments.length === 1 &&
    value.arguments[0]?.type === "Identifier"
    ? { id: value.arguments[0], wrapped: true }
    : undefined;
}

function topLevelConstant(model: ComponentModel, id: Identifier) {
  const binding = model.scopes.bindingOf(id);
  const declarator = binding?.declaration;
  return binding &&
    isTopLevel(binding, model) &&
    binding.kind === "const" &&
    declarator?.type === "VariableDeclarator"
    ? { binding, declarator }
    : undefined;
}

export function propertyName(
  property: Extract<Node, { type: "Property" }>,
): string | undefined {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name;
  }
  return property.key.type === "Literal"
    ? String(property.key.value)
    : undefined;
}

/**
 * Whether `node` is what `derived(node, …)` or
 * `derived([…, node], …)` reads.
 */
function derivedInput(
  model: ComponentModel,
  node: Node,
  parents: Map<Node, Node | null>,
): boolean {
  let input: Node = node;
  let parent = parents.get(node);
  if (parent?.type === "ArrayExpression") {
    input = parent;
    parent = parents.get(parent);
  }
  return (
    parent?.type === "CallExpression" &&
    parent.arguments[0] === input &&
    parent.callee.type === "Identifier" &&
    model.storeImports.get(parent.callee.name) === "derived"
  );
}

/** `id` must be handed on only in `holders`, the context object's. */
function mirroredStore(
  model: ComponentModel,
  id: Identifier,
  holders: ReadonlySet<Node>,
  parents: Map<Node, Node | null>,
  reactive: Map<Node, Guard[]>,
): Omit<MirroredStore, "readOnly" | "aliases"> | null {
  const constant = topLevelConstant(model, id);
  if (!constant) return null;
  const { binding, declarator } = constant;
  if (
    declarator.init?.type !== "CallExpression" ||
    declarator.init.callee.type !== "Identifier" ||
    model.storeImports.get(declarator.init.callee.name) !== "writable" ||
    declarator.init.arguments.length > 1 ||
    declarator.init.arguments[0]?.type === "SpreadElement"
  ) {
    return null;
  }
  const writes: Expression[] = [];
  for (const reference of binding.references) {
    const { parent } = reference;
    // Handed on in the context object, read as `$s`, or by `derived`.
    if (holders.has(parent) || derivedInput(model, reference.node, parents)) {
      continue;
    }
    if (reference.store && !reference.writes && !reference.mutates) continue;
    if (
      reference.store &&
      parent.type === "AssignmentExpression" &&
      parent.operator === "=" &&
      parent.left === reference.node &&
      reactive.has(parent)
    ) {
      writes.push(parent.right);
    } else if (
      !reference.store &&
      parent.type === "MemberExpression" &&
      parent.object === reference.node &&
      !parent.computed &&
      parent.property.type === "Identifier" &&
      parent.property.name === "set"
    ) {
      const call = parents.get(parent);
      const [value] = call?.type === "CallExpression" ? call.arguments : [];
      if (
        call?.type !== "CallExpression" ||
        call.callee !== parent ||
        call.arguments.length !== 1 ||
        !value ||
        value.type === "SpreadElement" ||
        !reactive.has(call)
      ) {
        return null;
      }
      writes.push(value);
    } else {
      return null;
    }
  }
  const [initial] = declarator.init.arguments;
  return { initial: initial ?? null, writes };
}

/**
 * Nothing leaks for a property read into a subscribed-only `const`; any
 * other read leaks the property, and any other use of the context `"*"`.
 */
function readContextUse(
  model: ComponentModel,
  call: Node,
  key: ContextKey,
  parents: Map<Node, Node | null>,
  leak: (key: ContextKey, property: string) => void,
): void {
  let value: Node = call;
  let parent = parents.get(call);
  // `getContext(k)?.p` reads only `p`.
  if (
    parent?.type === "MemberExpression" &&
    parent.object === call &&
    !parent.computed &&
    parent.property.type === "Identifier"
  ) {
    leak(key, parent.property.name);
    return;
  }
  // `getContext(k) ?? {}`
  if (parent?.type === "LogicalExpression" && parent.left === value) {
    value = parent;
    parent = parents.get(parent);
  }
  const declarator = topLevelConst(model, parent, value);
  if (!declarator) {
    leak(key, "*");
    return;
  }
  if (declarator.id.type === "ObjectPattern") {
    for (const property of declarator.id.properties) {
      const name =
        property.type === "Property" ? propertyName(property) : undefined;
      if (property.type !== "Property" || name === undefined) {
        leak(key, "*");
        return;
      }
      const target =
        property.value.type === "AssignmentPattern"
          ? property.value.left
          : property.value;
      if (target.type !== "Identifier" || !onlySubscribed(model, target)) {
        leak(key, name);
      }
    }
    return;
  }
  if (declarator.id.type !== "Identifier") {
    leak(key, "*");
    return;
  }
  const binding = model.scopes.bindingOf(declarator.id);
  for (const reference of binding?.references ?? []) {
    const { parent } = reference;
    if (reference.writes || reference.mutates) {
      leak(key, "*");
      return;
    }
    if (
      parent.type === "MemberExpression" &&
      parent.object === reference.node &&
      !parent.computed &&
      parent.property.type === "Identifier"
    ) {
      const name = parent.property.name;
      let read: Node = parent;
      let up = parents.get(read);
      if (up?.type === "ChainExpression") {
        read = up;
        up = parents.get(up);
      }
      // `ctx?.s ?? readable(false)`
      if (up?.type === "LogicalExpression" && up.left === read) {
        read = up;
        up = parents.get(up);
      }
      const alias = topLevelConst(model, up, read);
      if (alias?.id.type !== "Identifier" || !onlySubscribed(model, alias.id)) {
        leak(key, name);
      }
    } else if (
      !(parent.type === "IfStatement" && parent.test === reference.node) &&
      !(
        parent.type === "ConditionalExpression" &&
        parent.test === reference.node
      ) &&
      !(parent.type === "UnaryExpression" && parent.operator === "!")
    ) {
      leak(key, "*");
      return;
    }
  }
}

/** Only the instance script's top-level `const`s. */
function topLevelConst(
  model: ComponentModel,
  parent: Node | null | undefined,
  init: Node,
): VariableDeclarator | undefined {
  if (parent?.type !== "VariableDeclarator" || parent.init !== init) {
    return undefined;
  }
  const declaration = model.ast.instance?.content.body.find(
    (statement) =>
      statement.type === "VariableDeclaration" &&
      statement.kind === "const" &&
      statement.declarations.includes(parent),
  );
  return declaration ? parent : undefined;
}

function onlySubscribed(model: ComponentModel, id: Identifier): boolean {
  const binding = model.scopes.bindingOf(id);
  return (
    binding?.references.every(
      (reference) => reference.store && !reference.writes && !reference.mutates,
    ) ?? false
  );
}

/**
 * `$:` expression statements with their `if` guards; a loop, `&&` or
 * function drops one.
 */
function reactiveStatements(ast: AST.Root): Map<Node, Guard[]> {
  const found = new Map<Node, Guard[]>();
  const visit = (node: Node, guards: Guard[]): void => {
    switch (node.type) {
      case "BlockStatement":
        for (const statement of node.body) visit(statement, guards);
        return;
      case "IfStatement":
        visit(node.consequent, [...guards, { test: node.test, holds: true }]);
        if (node.alternate) {
          visit(node.alternate, [...guards, { test: node.test, holds: false }]);
        }
        return;
      case "ExpressionStatement":
        found.set(node.expression, guards);
        return;
    }
  };
  for (const statement of ast.instance?.content.body ?? []) {
    if (statement.type === "LabeledStatement" && statement.label.name === "$") {
      visit(statement.body, []);
    }
  }
  return found;
}

/**
 * The reads `declareDestructured` makes: one of `null` or `undefined`
 * throws as the component starts, so it never renders with that value.
 */
export const DESTRUCTURING_READS: WeakSet<object> = new WeakSet<object>();

/**
 * Each name becomes a read of its path from `read`; rest and computed keys
 * are unknown.
 */
function declareDestructured(
  model: ComponentModel,
  pattern: Pattern,
  read: Expression,
  lets: Set<string> | undefined,
): void {
  // The read takes the pattern's place in the source, for reports.
  const at = { start: pattern.start, end: pattern.end };
  const member = (property: Expression, computed: boolean) => {
    const node: Expression = {
      type: "MemberExpression",
      object: read,
      property,
      computed,
      optional: false,
      ...at,
    };
    DESTRUCTURING_READS.add(node);
    return node;
  };
  switch (pattern.type) {
    case "Identifier":
      model.declarations.set(pattern.name, read);
      lets?.add(pattern.name);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        const key =
          property.type !== "Property"
            ? undefined
            : !property.computed && property.key.type === "Identifier"
              ? property.key.name
              : property.key.type === "Literal" &&
                  typeof property.key.value === "string"
                ? property.key.value
                : undefined;
        if (property.type !== "Property" || key === undefined) {
          markUnknown(
            model,
            property.type === "RestElement"
              ? property.argument
              : property.value,
            "is declared by destructuring",
          );
          continue;
        }
        declareDestructured(
          model,
          property.value,
          member({ type: "Identifier", name: key, ...at }, false),
          lets,
        );
      }
      return;
    case "ArrayPattern":
      for (const [index, element] of pattern.elements.entries()) {
        if (!element) continue;
        if (element.type === "RestElement") {
          markUnknown(model, element.argument, "is declared by destructuring");
          continue;
        }
        declareDestructured(
          model,
          element,
          member({ type: "Literal", value: index, ...at }, true),
          lets,
        );
      }
      return;
    case "AssignmentPattern":
      declareDestructured(
        model,
        pattern.left,
        {
          type: "ConditionalExpression",
          test: {
            type: "BinaryExpression",
            operator: "===",
            left: read,
            right: { type: "Identifier", name: "undefined", ...at },
            ...at,
          },
          consequent: pattern.right,
          alternate: read,
          ...at,
        },
        lets,
      );
      return;
    default:
      markUnknown(model, pattern, "is declared by destructuring");
  }
}

function readTopLevelStatement(
  model: ComponentModel,
  statement: Node,
  isInstance: boolean,
  resolveImport: ModuleImportResolver,
  lets: Set<string> | undefined,
): void {
  if (statement.type === "ImportDeclaration") {
    const source = String(statement.source.value);
    const relative = source.startsWith(".");
    for (const specifier of statement.specifiers) {
      const local = specifier.local.name;
      if (!relative) model.packageImports.set(local, source);
      const imported =
        specifier.type === "ImportDefaultSpecifier"
          ? "default"
          : specifier.type === "ImportNamespaceSpecifier"
            ? "*"
            : specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : undefined;
      const resolved =
        relative && imported
          ? resolveImport(model.key, source, imported)
          : undefined;
      if (resolved && "component" in resolved) {
        model.componentImports.set(local, resolved.component);
      } else {
        model.otherImports.add(local);
        if (resolved && "members" in resolved) {
          model.memberImports.set(local, resolved.members);
        } else if (resolved && "string" in resolved) {
          model.importedStrings.set(local, resolved.string);
        } else if (resolved) {
          model.importedSymbols.set(local, resolved.symbol);
          model.importedHelpers.set(local, resolved.helper);
        }
      }
      if (source === "svelte/store" && imported) {
        model.storeImports.set(local, imported);
      }
    }
    return;
  }

  const isExport = statement.type === "ExportNamedDeclaration";
  const declaration = isExport ? statement.declaration : statement;
  if (!declaration) return;

  if (declaration.type === "VariableDeclaration") {
    for (const declarator of declaration.declarations) {
      const rune = runeCall(model, declarator);
      if (rune?.rune === "$props" && isInstance) {
        readPropsRune(model, declarator.id);
        continue;
      }
      if (declarator.id.type !== "Identifier") {
        if (isExport || rune || !declarator.init) {
          markUnknown(model, declarator.id, "is declared by destructuring");
        } else {
          declareDestructured(
            model,
            declarator.id,
            declarator.init,
            declaration.kind === "let" ? lets : undefined,
          );
        }
        continue;
      }
      // `$state(x)`, `$state.raw(x)` and `$derived(x)` hold `x`; any
      // other rune (`$derived.by`, `$props.id`) evaluates as unknown.
      const init =
        rune && VALUE_RUNES.has(rune.rune)
          ? rune.argument
          : (declarator.init ?? null);
      const { name } = declarator.id;
      if (isExport && isInstance && declaration.kind !== "const") {
        model.props.set(name, init);
        model.propNames.set(name, name);
      } else {
        model.declarations.set(name, init);
        if (declaration.kind === "let") lets?.add(name);
      }
    }
    return;
  }

  if (declaration.type === "FunctionDeclaration" && declaration.id) {
    model.declarations.set(declaration.id.name, FUNCTION_DECLARATION);
    model.functions.set(declaration.id.name, declaration);
    return;
  }

  const assignment =
    statement.type === "LabeledStatement" &&
    statement.label.name === "$" &&
    statement.body.type === "ExpressionStatement" &&
    statement.body.expression.type === "AssignmentExpression" &&
    statement.body.expression.operator === "="
      ? statement.body.expression
      : undefined;
  if (assignment?.left.type === "ObjectPattern") {
    // `$: ({ a, b: c } = f())` defines each name as a read of `f()`.
    const names = extractIdentifiers(assignment.left).map(({ name }) => name);
    if (
      names.some(
        (name) =>
          name.startsWith("$") ||
          model.declarations.has(name) ||
          model.props.has(name),
      )
    ) {
      return;
    }
    declareDestructured(model, assignment.left, assignment.right, undefined);
    model.reactiveDeclarations.add(assignment);
  } else if (assignment?.left.type === "Identifier") {
    const { name } = assignment.left;
    // `$: $store = …` writes a store, and a redefinition is just another
    // assignment: either way the name becomes unknown.
    if (
      (name.startsWith("$") && !name.startsWith("$$")) ||
      model.declarations.has(name) ||
      model.props.has(name)
    ) {
      return;
    }
    model.declarations.set(name, assignment.right);
    model.reactiveDeclarations.add(assignment);
  }
}

/** A component's or slot's attributes are handed on; an element's aren't. */
function onlyTests(
  parent: Node | undefined,
  child: Node,
  ancestors: readonly Node[],
): boolean {
  switch (parent?.type) {
    case "ExpressionTag": {
      const owner = ancestors.at(-1);
      const element = ancestors.at(-2);
      return !(
        owner?.type === "Attribute" &&
        (element?.type === "Component" ||
          element?.type === "SvelteComponent" ||
          element?.type === "SvelteSelf" ||
          element?.type === "SlotElement")
      );
    }
    case "IfStatement":
    case "IfBlock":
    case "ConditionalExpression":
      return parent.test === child;
    case "UnaryExpression":
      return parent.operator === "!" || parent.operator === "typeof";
    case "BinaryExpression":
      return ["===", "!==", "==", "!="].includes(parent.operator);
    case "ClassDirective":
      return true;
    default:
      return false;
  }
}

function mutates(parent: Node | undefined, child: Node): boolean {
  switch (parent?.type) {
    case "AssignmentExpression":
      return parent.left === child;
    case "UpdateExpression":
    case "BindDirective":
      return true;
    case "UnaryExpression":
      return parent.operator === "delete";
    case "CallExpression":
    case "NewExpression":
      return parent.callee === child;
    default:
      return false;
  }
}

/**
 * Whether the identifier at the top of `stack` is a name a destructuring
 * declaration declares (`a` in `const { a, b: [c = a] } = x`), not a read.
 */
function declaredByPattern(stack: readonly Node[]): boolean {
  let child = stack[stack.length - 1];
  for (let i = stack.length - 2; i >= 0; i--) {
    const up = stack[i];
    if (!up) return false;
    switch (up.type) {
      case "VariableDeclarator":
        return up.id === child && child !== stack[stack.length - 1];
      case "Property":
        if (up.value !== child || stack[i - 1]?.type !== "ObjectPattern") {
          return false;
        }
        break;
      case "AssignmentPattern":
        if (up.left !== child) return false;
        break;
      case "RestElement":
      case "ObjectPattern":
      case "ArrayPattern":
        break;
      default:
        return false;
    }
    child = up;
  }
  return false;
}

/**
 * Array methods the evaluator models, which change nothing they're
 * called on.
 */
export const ARRAY_METHODS: ReadonlySet<string> = new Set([
  "includes",
  "some",
  "every",
]);

/**
 * `x.includes(y)`, or `x.some(cb)` and `x.every(cb)` with an inert `cb`:
 * `name` if `parent` calls `child`, a member read, as that method.
 */
function calledArrayMethod(
  parent: Node | undefined,
  child: Node,
): string | undefined {
  if (
    parent?.type !== "CallExpression" ||
    parent.callee !== child ||
    child.type !== "MemberExpression" ||
    child.computed ||
    child.property.type !== "Identifier" ||
    !ARRAY_METHODS.has(child.property.name) ||
    parent.arguments.length !== 1
  ) {
    return undefined;
  }
  const { name } = child.property;
  const [callback] = parent.arguments;
  return name === "includes" || (callback && inertCallback(callback))
    ? name
    : undefined;
}

/** `(item) => item.x`: one parameter, a body that only reads. */
export function inertCallback(node: Node): node is FunctionNode {
  if (
    (node.type !== "ArrowFunctionExpression" &&
      node.type !== "FunctionExpression") ||
    node.async ||
    node.generator ||
    node.params.length > 1
  ) {
    return false;
  }
  let inert = true;
  forEachNode(node.body, (inner) => {
    switch (inner.type) {
      case "AssignmentExpression":
      case "UpdateExpression":
      case "CallExpression":
      case "NewExpression":
      case "AwaitExpression":
      case "YieldExpression":
      case "TaggedTemplateExpression":
      case "ThisExpression":
        inert = false;
        break;
      case "UnaryExpression":
        if (inner.operator === "delete") inert = false;
        break;
    }
  });
  return inert && callbackBody(node) !== undefined;
}

/** What a callback returns: its expression body or lone `return`. */
export function callbackBody(fn: FunctionNode): Node | undefined {
  if (fn.body.type !== "BlockStatement") return fn.body;
  const [only] = fn.body.body;
  return fn.body.body.length === 1 && only?.type === "ReturnStatement"
    ? (only.argument ?? undefined)
    : undefined;
}

/** Whether `parent` assigns `child`, a name, a new value. */
function assigns(parent: Node | undefined, child: Node): boolean {
  return (
    (parent?.type === "AssignmentExpression" && parent.left === child) ||
    parent?.type === "UpdateExpression" ||
    parent?.type === "BindDirective"
  );
}

function findEscapes(ast: AST.Root): Map<string, Escape> {
  const escapes = new Map<string, Escape>();
  const entry = (name: string): Escape => {
    let found = escapes.get(name);
    if (!found) {
      found = { full: false, paths: [] };
      escapes.set(name, found);
    }
    return found;
  };
  /**
   * `[array, name, path]` per name `{#each array as …}` declares: `path`
   * from the item to it, `null` if it isn't one (a rest element's).
   */
  const eachItems: Array<[string, string, string[] | null]> = [];
  /** Names assigned (`=`, `++`, `bind:`), not only mutated. */
  const written = new Set<string>();
  /** Names `x = …` rebinds. */
  const rebound = new Set<string>();
  const stack: Node[] = [];
  walk(ast, {
    enter(node, parent, key) {
      stack.push(node);
      if (
        node.type === "EachBlock" &&
        node.expression.type === "Identifier" &&
        node.context
      ) {
        const array = node.expression.name;
        for (const [name, path] of patternPaths(node.context, [])) {
          eachItems.push([array, name, path]);
        }
      }
      if (node.type !== "Identifier" || !isReference(node, parent)) return;
      if (node.name === "$$props") {
        const member = memberKey(parent);
        entry(member === undefined ? "*" : `$$props.${member}`).full = true;
        return;
      }
      if (
        // Declaring or exporting a name doesn't hand its value anywhere,
        // and `{#each name}` hands on its items (see `eachItems`).
        (parent?.type === "VariableDeclarator" && key === "id") ||
        declaredByPattern(stack) ||
        parent?.type === "ExportSpecifier" ||
        (parent?.type === "EachBlock" &&
          (key === "expression" || key === "context"))
      ) {
        return;
      }
      const path: string[] = [];
      let current: Node = node;
      let index = stack.length - 1;
      for (;;) {
        const up = stack[index - 1];
        if (up?.type !== "MemberExpression" || up.object !== current) break;
        path.push(memberKey(up) ?? "*");
        current = up;
        index--;
      }
      const consumer = stack[index - 1];
      const method =
        current !== node ? calledArrayMethod(consumer, current) : undefined;
      if (consumer?.type === "AssignmentExpression" && consumer.left === node) {
        // `x = …` rebinds `x` and leaves the value it held alone; the model
        // reads rebinds as writes (`guardedWrites`, `unknownNames`). An
        // `{#each}` item's is settled below, once every item is known.
        written.add(node.name);
        rebound.add(node.name);
      } else if (method) {
        // Calling it changes nothing on an array; on anything else it may.
        entry(node.name).paths.push([...path.slice(0, -1), `()${method}`]);
      } else if (mutates(consumer, current)) {
        entry(node.name).full = true;
        if (current === node && assigns(consumer, node)) written.add(node.name);
      } else if (path.length > 0) {
        entry(node.name).paths.push(path);
      } else if (
        !onlyTests(consumer, current, stack.slice(0, Math.max(0, index - 1)))
      ) {
        entry(node.name).full = true;
      }
    },
    leave() {
      stack.pop();
    },
  });
  // What happens to an item happens to its array's elements: an item
  // handed on is a path that matters only if items are objects. A name
  // destructured from an item is that path of it; a rest element's is
  // some path of it, so the whole item. Assigning a name writes back to
  // the object that holds it: the item, or the array for the item itself.
  for (const [, name] of eachItems) {
    if (rebound.has(name)) entry(name).full = true;
  }
  for (const [array, name, path] of eachItems.reverse()) {
    const itemEscape = escapes.get(name);
    if (!itemEscape) continue;
    const target = entry(array);
    if (!path) {
      target.paths.push(["[]"]);
      continue;
    }
    if (written.has(name)) target.paths.push(["[]", ...path].slice(0, -1));
    if (itemEscape.full) target.paths.push(["[]", ...path]);
    for (const read of itemEscape.paths) {
      target.paths.push(["[]", ...path, ...read]);
    }
  }
  return escapes;
}

/** Each name `pattern` declares, with its path in what it destructures. */
function patternPaths(
  pattern: Node,
  path: string[] | null,
): Array<[string, string[] | null]> {
  switch (pattern.type) {
    case "Identifier":
      return [[pattern.name, path]];
    case "AssignmentPattern":
      return patternPaths(pattern.left, path);
    case "RestElement":
      return patternPaths(pattern.argument, null);
    case "ObjectPattern":
      return pattern.properties.flatMap((property) => {
        if (property.type !== "Property") return patternPaths(property, null);
        const key = propertyName(property);
        return patternPaths(
          property.value,
          path && key !== undefined ? [...path, key] : null,
        );
      });
    case "ArrayPattern":
      return pattern.elements.flatMap((element, i) =>
        element ? patternPaths(element, path && [...path, String(i)]) : [],
      );
    default:
      return extractIdentifiers(pattern as Pattern).map(({ name }) => [
        name,
        null,
      ]);
  }
}

export function memberKey(parent: Node | null): string | undefined {
  if (parent?.type !== "MemberExpression") return undefined;
  const { property, computed } = parent;
  if (!computed && property.type === "Identifier") return property.name;
  return computed &&
    property.type === "Literal" &&
    typeof property.value === "string"
    ? property.value
    : undefined;
}

/** Rest elements, nested patterns and `let props = $props()` are unknown. */
function readPropsRune(model: ComponentModel, pattern: Pattern): void {
  if (pattern.type !== "ObjectPattern") {
    markUnknown(model, pattern, "holds every prop (`$props()`)");
    return;
  }
  for (const property of pattern.properties) {
    if (property.type === "RestElement") {
      markUnknown(model, property.argument, "is the rest of `$props()`");
      if (property.argument.type === "Identifier") {
        model.restPropsName = property.argument.name;
      }
      continue;
    }
    if (property.computed) {
      markUnknown(model, property.value, "has a computed `$props()` key");
      continue;
    }
    const passedAs = propertyName(property);
    const { value } = property;
    const [local, fallback] =
      value.type === "AssignmentPattern"
        ? [value.left, value.right]
        : [value, null];
    if (passedAs === undefined || local.type !== "Identifier") {
      markUnknown(model, value, "is a nested `$props()` pattern");
      continue;
    }
    // `initial` unwraps `$bindable(…)`.
    const binding = model.scopes.bindingOf(local);
    model.props.set(
      local.name,
      binding ? (binding.initial as Expression | null) : fallback,
    );
    model.propNames.set(local.name, passedAs);
  }
}

function topLevelBindings(scopes: Scopes): Binding[] {
  const bindings = [...scopes.instance.declarations.values()];
  if (scopes.module !== scopes.instance) {
    bindings.push(...scopes.module.declarations.values());
  }
  return bindings;
}

/**
 * A string literal, or a `const` holding a string or a symbol, local or
 * imported (`FORM_CONTEXT_KEY`).
 */
export function contextKey(
  node: Node | undefined,
  model: ComponentModel,
): ContextKey | undefined {
  if (node?.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  if (node?.type !== "Identifier") return undefined;
  const binding = model.scopes.bindingOf(node);
  if (!binding || !isTopLevel(binding, model)) return undefined;
  const imported = model.importedStrings.get(node.name);
  if (imported !== undefined) return imported;
  if (binding.kind === "import") {
    return model.importedSymbols.get(node.name)?.();
  }
  // `const KEY = "carbon:Form"` in the same file.
  const declarator = topLevelConstant(model, node)?.declarator;
  const init = declarator?.init;
  if (init?.type === "Literal" && typeof init.value === "string") {
    return init.value;
  }
  if (declarator?.id.type !== "Identifier") return undefined;
  const declaration = moduleDeclaration(model.key, node.name);
  return symbolKey(
    init,
    model.scopes,
    // The instance script may reuse a name of `<script module>`'s.
    binding.scope === model.scopes.module
      ? declaration
      : `${declaration}\0instance`,
  );
}

function moduleDeclaration(module: string, name: string): string {
  return `${module}\0${name}`;
}

// `Symbol()` takes `declaration` as its key, because two with one
// description still differ; `Symbol.for("x")` is one key wherever
// it's written.
function symbolKey(
  init: Node | null | undefined,
  scopes: Scopes,
  declaration: string,
): symbol | undefined {
  if (init?.type !== "CallExpression" || init.arguments.length > 1) {
    return undefined;
  }
  const { callee } = init;
  const [description] = init.arguments;
  if (
    description &&
    !(description.type === "Literal" && typeof description.value === "string")
  ) {
    return undefined;
  }
  const isSymbol = (node: Node) =>
    node.type === "Identifier" &&
    node.name === "Symbol" &&
    scopes.bindingOf(node) === null;
  if (isSymbol(callee)) return Symbol.for(`declared:${declaration}`);
  return description &&
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "for" &&
    isSymbol(callee.object)
    ? Symbol.for(`registered:${String(description.value)}`)
    : undefined;
}

const programScopes = new WeakMap<Declaration["program"], Scopes>();

function exportedSymbolKey({
  module,
  name,
  program,
}: Declaration): symbol | undefined {
  const scopes = programScopes.get(program) ?? analyzeScopes(program);
  programScopes.set(program, scopes);
  const binding = scopes.module.declarations.get(name);
  const declarator = binding?.declaration;
  return binding?.kind === "const" &&
    declarator?.type === "VariableDeclarator" &&
    declarator.id.type === "Identifier"
    ? symbolKey(declarator.init, scopes, moduleDeclaration(module, name))
    : undefined;
}

/**
 * Not a nested scope (parameter, `{#each}`, `let:`, `{@const}`) reusing
 * the name.
 */
export function isTopLevel(binding: Binding, model: ComponentModel): boolean {
  return (
    binding.scope === model.scopes.instance ||
    binding.scope === model.scopes.module
  );
}
