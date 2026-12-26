import type { Binding } from "svelte-ast/scope";
import {
  type AST,
  type Expression,
  type Identifier,
  skipTypeWrappers,
} from "svelte-ast/walk";

import type { Node } from "./ast";
import {
  ARRAY_METHODS,
  callbackBody,
  type ComponentModel,
  type ContextKey,
  contextKey,
  DESTRUCTURING_READS,
  FUNCTION_DECLARATION,
  type FunctionNode,
  type GuardedWrite,
  inertCallback,
  isTopLevel,
  memberKey,
  propertyName,
} from "./component-model";
import { type ComponentUsage, newComponentUsage } from "./usage";
import {
  binary,
  BOOLEAN,
  EMPTY_ARRAY,
  flatMap,
  isNullish,
  isObject,
  isShape,
  isStore,
  isStructured,
  isTruthy,
  itemsOf,
  join,
  MAX_SHAPE_SIZE,
  OBJECT,
  possible,
  type Primitive,
  readProperty,
  shape,
  storeOf,
  stringify,
  truthOf,
  typeOf,
  UNDEFINED,
  UNKNOWN,
  type Value,
  valueKey,
} from "./values";

/** What `getContext(key)` can return: `undefined` if nothing provides it. */
export type ContextResolver = (key: ContextKey) => Value;

export type EvalScope = {
  readonly model: ComponentModel;
  readonly usage: ComponentUsage;
  readonly context: ContextResolver;
  readonly memo: Map<string, Value>;
  /** Names being evaluated, so a cycle reads as unknown instead of looping. */
  readonly pending: Set<string>;
  /** Enclosing `{#each}` items; replaced, never mutated. */
  locals: ReadonlyMap<Binding, Value>;
  readonly imported: ReadonlyMap<string, Value>;
  readonly svelteMajor: number | undefined;
};

const NO_LOCALS: ReadonlyMap<Binding, Value> = new Map();
const NO_IMPORTS: ReadonlyMap<string, Value> = new Map();

export function createScope(
  model: ComponentModel,
  usage: ComponentUsage,
  context: ContextResolver,
  options: {
    imported?: ReadonlyMap<string, Value> | undefined;
    svelteMajor?: number | undefined;
  } = {},
): EvalScope {
  return {
    model,
    usage,
    context,
    memo: new Map(),
    pending: new Set(),
    locals: NO_LOCALS,
    imported: options.imported ?? NO_IMPORTS,
    svelteMajor: options.svelteMajor,
  };
}

function nestedBinding(
  node: Identifier,
  scope: EvalScope,
): Binding | undefined {
  const binding = scope.model.scopes.bindingOf(node);
  return binding && !isTopLevel(binding, scope.model) ? binding : undefined;
}

/** The name a parent passes prop `name` by (`class` for `className`). */
function passedAs(name: string, model: ComponentModel): string {
  return model.propNames.get(name) ?? name;
}

function evaluateIdentifier(node: Identifier, scope: EvalScope): Value {
  const nested = nestedBinding(node, scope);
  if (!nested) return lookup(node.name, scope);
  // `$item` reads a store a nested binding holds: unknown.
  if (nested.name !== node.name) return UNKNOWN;
  return scope.locals.get(nested) ?? nestedValue(nested, scope);
}

/** Where a nested name's value comes from: what `pattern` destructures. */
type NestedSource = { pattern: Node; value: (scope: EvalScope) => Value };

/**
 * A `{@const}`'s initializer, an `{#each}` item, or a snippet parameter's
 * arguments, where every use of the snippet calls it (see `snippetCalls`).
 */
function nestedSource(
  binding: Binding,
  model: ComponentModel,
): NestedSource | undefined {
  const { declaration } = binding;
  switch (declaration.type) {
    case "VariableDeclarator": {
      const { init } = declaration;
      return binding.kind === "const-tag" && init
        ? { pattern: declaration.id, value: (scope) => evaluate(init, scope) }
        : undefined;
    }
    case "EachBlock": {
      const { context, expression } = declaration;
      return binding.kind === "each" && context
        ? {
            pattern: context,
            value: (scope) => itemsOf(evaluate(expression, scope)),
          }
        : undefined;
    }
    case "SnippetBlock": {
      if (binding.kind !== "snippet-param" || !binding.node) return undefined;
      const { node } = binding;
      const index = declaration.parameters.findIndex(
        (parameter) =>
          parameter.start <= node.start && node.end <= parameter.end,
      );
      const calls = snippetCalls(declaration, model);
      const pattern = declaration.parameters[index];
      if (!pattern || !calls) return undefined;
      return {
        pattern,
        value: (scope) => {
          let value: Value = possible();
          for (const call of calls) {
            const argument = call.arguments[index];
            if (argument?.type === "SpreadElement") return UNKNOWN;
            value = join(
              value,
              argument ? evaluate(argument, scope) : UNDEFINED,
            );
            if (value === UNKNOWN) return UNKNOWN;
          }
          return value;
        },
      };
    }
    default:
      return undefined;
  }
}

type CallNode = Extract<Node, { type: "CallExpression" }>;

const SNIPPET_CALLS = new WeakMap<
  AST.SnippetBlock,
  readonly CallNode[] | null
>();

/**
 * Every call of `snippet` (`{@render row(x)}`), or `null` if anything else
 * uses it, such as a component it's passed to, by name or as content.
 */
function snippetCalls(
  snippet: AST.SnippetBlock,
  model: ComponentModel,
): readonly CallNode[] | null {
  const cached = SNIPPET_CALLS.get(snippet);
  if (cached !== undefined) return cached;
  const binding = model.scopes.bindingOf(snippet.expression);
  const owner = binding?.scope.node?.type;
  let calls: CallNode[] | null = [];
  if (
    !binding ||
    owner === undefined ||
    owner === "Component" ||
    owner.startsWith("Svelte")
  ) {
    calls = null;
  } else {
    for (const { node, parent } of binding.references) {
      if (parent.type !== "CallExpression" || parent.callee !== node) {
        calls = null;
        break;
      }
      calls.push(parent);
    }
  }
  SNIPPET_CALLS.set(snippet, calls);
  return calls;
}

/**
 * A nested name where the walk hasn't bound it: worked out from where
 * it's declared, with the names around that also read where they're
 * declared. Not memoized, since the walk's bindings can differ.
 */
function nestedValue(binding: Binding, scope: EvalScope): Value {
  const source = nestedSource(binding, scope.model);
  // Names can't start with `#`, so this can't collide with one.
  const key = `#nested:${binding.node?.start}`;
  if (!source || scope.pending.has(key)) return UNKNOWN;
  scope.pending.add(key);
  try {
    let value = source.value(scope);
    if (source.pattern !== binding.node) {
      const parts = new Map<Binding, Value>();
      bindPattern(source.pattern, value, parts, scope);
      value = parts.get(binding) ?? UNKNOWN;
    }
    // An item's escapes are its array's (see `findEscapes`).
    return binding.kind === "each"
      ? value
      : keepIfContained(value, binding.name, scope.model);
  } finally {
    scope.pending.delete(key);
  }
}

function lookup(name: string, scope: EvalScope): Value {
  if (name === "undefined") return UNDEFINED;
  const { model } = scope;
  if (model.unknownNames.has(name)) return UNKNOWN;
  const cached = scope.memo.get(name);
  if (cached !== undefined) return cached;
  if (scope.pending.has(name)) return UNKNOWN;

  scope.pending.add(name);
  let value: Value;
  try {
    value = keepIfContained(
      withGuardedWrites(resolve(name, scope), name, scope),
      name,
      model,
    );
  } finally {
    scope.pending.delete(name);
  }
  scope.memo.set(name, value);
  return value;
}

/** Unknown if a live guarded write assigns something unknown or an object. */
function withGuardedWrites(
  value: Value,
  name: string,
  scope: EvalScope,
): Value {
  const writes = scope.model.guardedWrites.get(name);
  if (!writes || value === UNKNOWN) return value;
  for (const write of liveWrites(writes, scope)) {
    const written = evaluate(write.value, scope);
    if (written === UNKNOWN || [...written].some(isObject)) return UNKNOWN;
    value = join(value, written);
  }
  return value;
}

function liveWrites(
  writes: readonly GuardedWrite[],
  scope: EvalScope,
): GuardedWrite[] {
  return writes.filter(({ guards }) =>
    guards.every(({ test, holds }) => {
      const truth = truthOf(evaluate(test, scope));
      return truth === "either" || (truth === "truthy") === holds;
    }),
  );
}

/**
 * Widens known objects to some object unless nothing can mutate them
 * (see `ComponentModel.escapes`).
 */
function keepIfContained(
  value: Value,
  name: string,
  model: ComponentModel,
): Value {
  if (value === UNKNOWN || ![...value].some(isStructured)) return value;
  const own = model.escapes.get(name);
  const contained =
    !model.escapes.get("*")?.full &&
    !model.escapes.get(`$$props.${passedAs(name, model)}`)?.full &&
    !own?.full &&
    !(own?.paths ?? []).some((path) => mayReachObject(value, path));
  return contained ? value : withoutContents(value);
}

function withoutContents(value: Value): Value {
  return flatMap(value, (p) => possible(isStructured(p) ? OBJECT : p));
}

function mayReachObject(value: Value, path: readonly string[]): boolean {
  let current = value;
  for (const segment of path) {
    current =
      segment === "[]"
        ? itemsOf(current)
        : segment === "*"
          ? flatMap(current, ownValues)
          : segment.startsWith("()")
            ? // A modeled array method: nothing reachable, unless it's
              // some other object's method.
              flatMap(current, (p) =>
                isArrayValue(p) || typeof p === "string" ? possible() : UNKNOWN,
              )
            : // Nothing is reachable from `null` or `undefined`.
              flatMap(current, (p) =>
                isNullish(p) ? UNDEFINED : readProperty(p, segment),
              );
    if (current === UNKNOWN) return true;
  }
  // A store's value already counts every write anyone can make to it.
  return (
    current === UNKNOWN || [...current].some((p) => isObject(p) && !isStore(p))
  );
}

/** What `p[anyKey]` can give: its own values, `undefined`, or anything. */
function ownValues(p: Primitive): Value {
  if (isNullish(p)) return UNDEFINED;
  if (!isShape(p)) return UNKNOWN;
  let value = UNDEFINED;
  for (const own of p.kind === "object" ? p.props.values() : p.elements) {
    value = join(value, own);
  }
  return value;
}

/**
 * Binds `{#each}` `node`'s item while its body is walked; returns
 * the unbind.
 */
export function bindEach(
  node: Extract<Node, { type: "EachBlock" }>,
  scope: EvalScope,
): () => void {
  const items = itemsOf(evaluate(node.expression, scope));
  const outer = scope.locals;
  const locals = new Map(outer);
  bindPattern(node.context, items, locals, scope);
  scope.locals = locals;
  return () => {
    scope.locals = outer;
  };
}

/**
 * Binds each name `pattern` declares to what it holds once `value` is
 * destructured; a rest element's stays unknown, and so does an `{#each}`
 * index (not in `pattern`).
 */
function bindPattern(
  pattern: Node | null,
  value: Value,
  locals: Map<Binding, Value>,
  scope: EvalScope,
): void {
  switch (pattern?.type) {
    case "Identifier": {
      const binding = scope.model.scopes.bindingOf(pattern);
      if (binding) locals.set(binding, value);
      return;
    }
    case "AssignmentPattern":
      bindPattern(
        pattern.left,
        withDefault(value, pattern.right, scope),
        locals,
        scope,
      );
      return;
    case "RestElement":
      bindPattern(pattern.argument, UNKNOWN, locals, scope);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        if (property.type !== "Property") {
          bindPattern(property, UNKNOWN, locals, scope);
          continue;
        }
        const key = propertyName(property);
        const part =
          key === undefined
            ? UNKNOWN
            : // Destructuring `null` or `undefined` throws: no value to bind.
              flatMap(value, (p) =>
                isNullish(p) ? possible() : readProperty(p, key),
              );
        bindPattern(property.value, part, locals, scope);
      }
      return;
    case "ArrayPattern":
      for (const [i, element] of pattern.elements.entries()) {
        if (!element) continue;
        // Only arrays are read by index; other iterables stay unknown.
        const part = flatMap(value, (p) =>
          isNullish(p)
            ? possible()
            : p === EMPTY_ARRAY || (isShape(p) && p.kind === "array")
              ? readProperty(p, String(i))
              : UNKNOWN,
        );
        bindPattern(element, part, locals, scope);
      }
      return;
  }
}

/** `value`, with `fallback` where it may be `undefined` (a default). */
function withDefault(
  value: Value,
  fallback: Expression,
  scope: EvalScope,
): Value {
  if (value === UNKNOWN || !value.has(undefined)) return value;
  const defined = new Set(value);
  defined.delete(undefined);
  return join(defined, evaluate(fallback, scope));
}

function resolve(name: string, scope: EvalScope): Value {
  const { model, usage } = scope;

  if (model.props.has(name)) {
    if (usage.open) return UNKNOWN;
    const fallback = model.props.get(name);
    const defaultValue = fallback ? evaluate(fallback, scope) : UNDEFINED;
    const key = passedAs(name, model);
    const given = usage.props.get(key);
    if (given === undefined) return defaultValue;
    // A prop passed as `undefined` falls back to its default.
    const passesUndefined = given === UNKNOWN || given.has(undefined);
    return usage.omitted.has(key) || passesUndefined
      ? join(given, defaultValue)
      : given;
  }

  const declaration = model.declarations.get(name);
  if (declaration === FUNCTION_DECLARATION) return possible(OBJECT);
  if (declaration !== undefined) {
    return declaration ? evaluate(declaration, scope) : UNDEFINED;
  }

  if (model.componentImports.has(name)) return possible(OBJECT);
  const imported = scope.imported.get(name);
  if (imported && model.otherImports.has(name)) return imported;

  // `$store` reads a store's value: `undefined` if the store itself is
  // (Svelte doesn't subscribe to a missing store), and a `readable` one's
  // never changes.
  if (name.startsWith("$") && !name.startsWith("$$") && name.length > 1) {
    return flatMap(lookup(name.slice(1), scope), (p) =>
      isNullish(p) ? UNDEFINED : isStore(p) ? p.value : UNKNOWN,
    );
  }

  return UNKNOWN;
}

export function isPropsObject(node: Identifier, scope: EvalScope): boolean {
  const { name } = node;
  return (
    (name === "$$props" ||
      name === "$$restProps" ||
      name === scope.model.restPropsName) &&
    !nestedBinding(node, scope)
  );
}

export type PassedProp = {
  value: Value;
  maybeAbsent: boolean;
  why?: string | undefined;
};

/** `undefined` when usage is open; rest objects hold only undeclared keys. */
function passedProps(
  scope: EvalScope,
  name: string,
): Map<string, PassedProp> | undefined {
  const { model, usage } = scope;
  if (usage.open) return undefined;
  const rest = name !== "$$props";
  const declared = new Set(rest ? model.propNames.values() : []);
  // Svelte 5 leaves `children` out of `$$props` and `$$restProps` (not
  // out of the rest of `$props()`).
  const legacy = name !== model.restPropsName;
  const props = new Map<string, PassedProp>();
  for (const [key, value] of usage.props) {
    if (declared.has(key)) continue;
    let maybeAbsent = usage.omitted.has(key);
    if (legacy && key === "children") {
      const { svelteMajor } = scope;
      if (svelteMajor === undefined) maybeAbsent = true;
      else if (svelteMajor >= 5) continue;
    }
    props.set(key, {
      value,
      maybeAbsent,
      why: usage.unknownBecause.get(key),
    });
  }
  return props;
}

export function spreadProps(
  argument: Expression,
  scope: EvalScope,
): Map<string, PassedProp> | undefined {
  if (argument.type === "Identifier" && isPropsObject(argument, scope)) {
    return passedProps(scope, argument.name);
  }
  return spreadObjects(evaluate(argument, scope));
}

/**
 * Each possibility must be an object literal or nullish; a key some lack
 * may be absent.
 */
function spreadObjects(value: Value): Map<string, PassedProp> | undefined {
  if (value === UNKNOWN || value.size === 0) return undefined;
  const objects: ReadonlyMap<string, Value>[] = [];
  for (const p of value) {
    if (isNullish(p)) objects.push(new Map());
    else if (isShape(p) && p.kind === "object") objects.push(p.props);
    else return undefined;
  }
  const props = new Map<string, PassedProp>();
  for (const object of objects) {
    for (const [key, propValue] of object) {
      const passed = props.get(key);
      props.set(key, {
        value: passed ? join(passed.value, propValue) : propValue,
        maybeAbsent: false,
      });
    }
  }
  for (const [key, passed] of props) {
    passed.maybeAbsent = objects.some((object) => !object.has(key));
  }
  return props;
}

const MAX_WHY_DEPTH = 8;
const PATH_SEPARATOR = /[\\/]/;
const MAX_SNIPPET = 40;

function snippet(node: Node | Expression, scope: EvalScope): string {
  const start = "start" in node ? node.start : 0;
  const end = "end" in node ? node.end : start;
  const text = scope.model.code.slice(start, end).replace(/\s+/g, " ");
  return text.length > MAX_SNIPPET
    ? `${text.slice(0, MAX_SNIPPET - 1)}…`
    : text;
}

/** For the report: the first part of `node` the analysis can't read. */
function whyUnknown(
  node: Node | Expression,
  scope: EvalScope,
  depth = 0,
): string | undefined {
  if (depth > MAX_WHY_DEPTH || evaluate(node, scope) !== UNKNOWN) {
    return undefined;
  }
  const inner = (child: Node | Expression | null | undefined) =>
    child ? whyUnknown(child, scope, depth + 1) : undefined;
  switch (node.type) {
    case "Identifier": {
      const nested = nestedBinding(node, scope);
      if (!nested) return whyNameUnknown(node.name, scope, depth);
      const init =
        nested.name === node.name &&
        nested.kind === "const-tag" &&
        nested.declaration.type === "VariableDeclarator" &&
        nested.declaration.init;
      const why = init && inner(init);
      return why
        ? `\`${node.name}\`: ${why}`
        : `\`${node.name}\` ${NESTED_REASONS[nested.kind] ?? "is declared in a nested scope"}`;
    }
    case "CallExpression": {
      const { callee } = node;
      // A modeled built-in is unknown for what it reads.
      const read = builtinCall(node, scope)
        ? node.arguments
        : callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.property.type === "Identifier" &&
            ARRAY_METHODS.has(callee.property.name)
          ? [callee.object]
          : [];
      for (const part of read) {
        const why = inner(part);
        if (why) return why;
      }
      return `calls \`${snippet(node.callee, scope)}()\``;
    }
    case "MemberExpression":
      return `reads \`${snippet(node, scope)}\``;
    case "TemplateLiteral":
      for (const expression of node.expressions) {
        const why = inner(expression);
        if (why) return why;
      }
      break;
    case "BinaryExpression":
    case "LogicalExpression":
      return inner(node.left) ?? inner(node.right);
    case "ConditionalExpression":
      return (
        inner(node.test) ?? inner(node.consequent) ?? inner(node.alternate)
      );
    case "UnaryExpression":
      return inner(node.argument);
    case "ChainExpression":
      return inner(node.expression);
  }
  return `\`${snippet(node, scope)}\` isn't read by the analysis`;
}

/**
 * Lazy `whyUnknown` with the current `{#each}` bindings, which the walk
 * has moved past by then.
 */
export function whyUnknownLater(
  node: Node | Expression,
  scope: EvalScope,
): () => string | undefined {
  const locals = scope.locals;
  return () => {
    const current = scope.locals;
    scope.locals = locals;
    try {
      return whyUnknown(node, scope);
    } finally {
      scope.locals = current;
    }
  };
}

const NESTED_REASONS: Partial<Record<Binding["kind"], string>> = {
  param: "is a parameter",
  "snippet-param": "is a snippet parameter",
  each: "is an `{#each}` item the analysis can't read",
  "each-index": "is an `{#each}` index",
  "let-directive": "comes from a slot (`let:`)",
  "const-tag": "is declared by `{@const}`",
  "await-value": "is what an `{#await}` resolves to",
  "await-error": "is what an `{#await}` rejects with",
};

function whyNameUnknown(name: string, scope: EvalScope, depth: number): string {
  const { model, usage } = scope;
  const component = model.key.split(PATH_SEPARATOR).pop() ?? model.key;
  const reason = model.unknownReasons.get(name);
  if (reason) return `\`${name}\` ${reason}`;
  const writes = model.guardedWrites.get(name);
  const write = writes && liveWrites(writes, scope)[0];
  if (write && lookup(name, scope) === UNKNOWN) {
    return `\`${name}\` is assigned at line ${write.line}`;
  }
  if (model.props.has(name)) {
    if (usage.open) {
      return `\`${name}\` is a prop of ${component}, which is rendered with any props${usage.openReason ? ` (${usage.openReason})` : ""}`;
    }
    const because = usage.unknownBecause.get(passedAs(name, model));
    return because
      ? `\`${name}\` comes from ${because}`
      : `\`${name}\` is passed a value the analysis can't read`;
  }
  const declaration = model.declarations.get(name);
  if (declaration && declaration !== FUNCTION_DECLARATION) {
    const why = whyUnknown(declaration, scope, depth + 1);
    if (why) return `\`${name}\`: ${why}`;
  }
  if (model.otherImports.has(name)) return `\`${name}\` is imported`;
  if (name.startsWith("$") && !name.startsWith("$$")) {
    return `\`${name}\` reads a store`;
  }
  return `\`${name}\` isn't declared in ${component}`;
}

function booleanOf(value: Value, negate: boolean): Value {
  const truth = truthOf(value);
  return truth === "either"
    ? BOOLEAN
    : possible((truth === "truthy") !== negate);
}

export function evaluate(node: Node | Expression, scope: EvalScope): Value {
  const value = skipTypeWrappers(node);
  if (value !== node) return evaluate(value, scope);
  switch (node.type) {
    case "Literal":
      return "regex" in node && node.regex
        ? possible(OBJECT)
        : typeof node.value === "bigint" || node.value instanceof RegExp
          ? UNKNOWN
          : possible(node.value);

    case "Identifier":
      return evaluateIdentifier(node, scope);

    case "TemplateLiteral": {
      let result = possible(node.quasis[0]?.value.cooked ?? "");
      for (const [i, expression] of node.expressions.entries()) {
        result = binary(
          "+",
          binary("+", result, stringify(evaluate(expression, scope))),
          possible(node.quasis[i + 1]?.value.cooked ?? ""),
        );
      }
      return result;
    }

    case "LogicalExpression": {
      const right = () => evaluate(node.right, scope);
      return flatMap(evaluate(node.left, scope), (p) => {
        if (node.operator === "&&") return isTruthy(p) ? right() : possible(p);
        if (node.operator === "||") return isTruthy(p) ? possible(p) : right();
        return isNullish(p) ? right() : possible(p);
      });
    }

    case "ConditionalExpression": {
      const truth = truthOf(evaluate(node.test, scope));
      if (truth === "truthy") return evaluate(node.consequent, scope);
      if (truth === "falsy") return evaluate(node.alternate, scope);
      return join(
        evaluate(node.consequent, scope),
        evaluate(node.alternate, scope),
      );
    }

    case "UnaryExpression":
      switch (node.operator) {
        case "void":
          return UNDEFINED;
        case "typeof":
          return typeOf(evaluate(node.argument, scope));
        case "!":
          return booleanOf(evaluate(node.argument, scope), true);
        default:
          return UNKNOWN;
      }

    case "BinaryExpression":
      return binary(
        node.operator,
        evaluate(node.left, scope),
        evaluate(node.right, scope),
      );

    case "SequenceExpression": {
      const last = node.expressions.at(-1);
      return last ? evaluate(last, scope) : UNKNOWN;
    }

    case "CallExpression":
      return evaluateCall(node, scope);

    case "MemberExpression":
      return evaluateMember(node, scope);

    case "ChainExpression":
      return evaluate(node.expression, scope);

    case "ArrayExpression":
      // Fresh: known until something that holds it changes it.
      if (node.elements.length === 0) return possible(EMPTY_ARRAY);
      if (
        node.elements.length > MAX_SHAPE_SIZE ||
        node.elements.some((element) => element?.type === "SpreadElement")
      ) {
        return possible(OBJECT);
      }
      return possible(
        shape({
          kind: "array",
          elements: node.elements.map((element) =>
            element ? evaluate(element, scope) : UNDEFINED,
          ),
        }),
      );

    case "ObjectExpression":
      return objectShape(node, scope);

    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "ClassExpression":
    case "NewExpression":
      return possible(OBJECT);

    default:
      return UNKNOWN;
  }
}

function evaluateCall(
  node: Extract<Node, { type: "CallExpression" }>,
  scope: EvalScope,
): Value {
  const { callee, arguments: args } = node;
  const builtin = builtinCall(node, scope);
  if (builtin) return evaluateBuiltin(node, builtin, scope);
  if (
    callee.type !== "Identifier" ||
    scope.model.unknownNames.has(callee.name) ||
    nestedBinding(callee, scope)
  ) {
    return UNKNOWN;
  }
  const [first] = args;
  const argument = () =>
    first && first.type !== "SpreadElement" ? evaluate(first, scope) : UNKNOWN;

  switch (callee.name) {
    case "Boolean":
      return booleanOf(argument(), false);
    case "String":
      return stringify(argument());
    case "getContext": {
      const key = contextKey(first, scope.model);
      return key === undefined ? UNKNOWN : scope.context(key);
    }
  }
  if (
    scope.model.storeImports.get(callee.name) === "readable" &&
    args.length <= 1
  ) {
    return storeOf(first ? argument() : UNDEFINED);
  }
  const fn = knownFunction(callee.name, scope);
  if (fn) return callValue(fn, args, scope, scope);
  const helper = scope.model.importedHelpers.get(callee.name)?.();
  if (!helper) return UNKNOWN;
  return callValue(
    helper.fn,
    args,
    scope,
    createScope(helper.model, newComponentUsage(), () => UNKNOWN),
  );
}

const MATH = new Map<string, (...numbers: number[]) => number>([
  ["abs", Math.abs],
  ["ceil", Math.ceil],
  ["floor", Math.floor],
  ["max", Math.max],
  ["min", Math.min],
  ["round", Math.round],
  ["sign", Math.sign],
  ["trunc", Math.trunc],
]);

type Builtin =
  | { kind: "isArray" | "math"; name: string }
  | { kind: "includes" | "some" | "every"; arrays: readonly Primitive[] };

const isArrayValue = (p: Primitive): boolean =>
  p === EMPTY_ARRAY || (isShape(p) && p.kind === "array");

/**
 * The built-in `node` calls, if it's one the evaluator models:
 * `Array.isArray`, `Math.round` and the like, or `includes`, `some` and
 * `every` on what's only ever arrays or strings (`some` and `every` with a
 * callback written inline that changes nothing). Then calling it runs
 * nothing else.
 */
export function builtinCall(
  node: Extract<Node, { type: "CallExpression" }>,
  scope: EvalScope,
): Builtin | undefined {
  const { callee } = node;
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.optional ||
    callee.property.type !== "Identifier" ||
    node.arguments.some((argument) => argument.type === "SpreadElement")
  ) {
    return undefined;
  }
  const name = callee.property.name;
  const { object } = callee;
  if (object.type === "Identifier") {
    // A global, not a name the component declares or imports.
    const global = !scope.model.scopes.bindingOf(object);
    if (global && object.name === "Array" && name === "isArray") {
      return { kind: "isArray", name };
    }
    if (global && object.name === "Math" && MATH.has(name)) {
      return { kind: "math", name };
    }
  }
  if (!ARRAY_METHODS.has(name)) return undefined;
  if (object.type === "Super" || node.arguments.length !== 1) return undefined;
  const [callback] = node.arguments;
  if (!callback) return undefined;
  if (name !== "includes" && !inertCallback(callback)) {
    return undefined;
  }
  const receiver = evaluate(object, scope);
  if (
    receiver === UNKNOWN ||
    ![...receiver].every(
      (p) => isArrayValue(p) || (name === "includes" && typeof p === "string"),
    )
  ) {
    return undefined;
  }
  return {
    kind: name as "includes" | "some" | "every",
    arrays: [...receiver],
  };
}

function evaluateBuiltin(
  node: Extract<Node, { type: "CallExpression" }>,
  builtin: Builtin,
  scope: EvalScope,
): Value {
  const args = node.arguments as Expression[];
  switch (builtin.kind) {
    case "isArray": {
      const value = args[0] ? evaluate(args[0], scope) : UNDEFINED;
      // Some object: an array or not.
      return flatMap(value, (p) =>
        isArrayValue(p)
          ? possible(true)
          : p === OBJECT
            ? BOOLEAN
            : possible(false),
      );
    }
    case "math":
      return mathValue(
        MATH.get(builtin.name)!,
        args.map((a) => evaluate(a, scope)),
      );
    case "includes": {
      const [first] = args;
      if (!first) return UNKNOWN;
      const needle = evaluate(first, scope);
      if (needle === UNKNOWN) return UNKNOWN;
      let result: Value = possible();
      for (const p of builtin.arrays) {
        result = join(
          result,
          typeof p === "string"
            ? stringIncludes(p, needle)
            : arrayIncludes(elementsOf(p), needle),
        );
      }
      return result;
    }
    case "some":
    case "every": {
      const fn = args[0] as FunctionNode;
      const body = callbackBody(fn)!;
      const [param] = fn.params;
      const wanted = builtin.kind === "some" ? "truthy" : "falsy";
      let result: Value = possible();
      for (const p of builtin.arrays) {
        let found = false;
        let unsure = false;
        for (const element of elementsOf(p)) {
          const truth = withLocals(scope, param, element, () =>
            truthOf(evaluate(body, scope)),
          );
          if (truth === wanted) found = true;
          else if (truth === "either") unsure = true;
        }
        // `some` is true once one is truthy; `every` false once one is falsy.
        result = join(
          result,
          found
            ? possible(builtin.kind === "some")
            : unsure
              ? BOOLEAN
              : possible(builtin.kind === "every"),
        );
      }
      return result;
    }
  }
}

function elementsOf(p: Primitive): readonly Value[] {
  return isShape(p) && p.kind === "array" ? p.elements : [];
}

/** Evaluates `run` with `param` bound to `value`. */
function withLocals<T>(
  scope: EvalScope,
  param: Node | undefined,
  value: Value,
  run: () => T,
): T {
  const outer = scope.locals;
  const locals = new Map(outer);
  if (param) bindPattern(param, value, locals, scope);
  scope.locals = locals;
  try {
    return run();
  } finally {
    scope.locals = outer;
  }
}

const MAX_MATH_RESULTS = 32;

function mathValue(
  fn: (...numbers: number[]) => number,
  values: Value[],
): Value {
  let combinations: number[][] = [[]];
  for (const value of values) {
    if (value === UNKNOWN) return UNKNOWN;
    const next: number[][] = [];
    for (const p of value) {
      // Anything else is coerced first: not modeled.
      if (typeof p !== "number") return UNKNOWN;
      for (const combination of combinations) next.push([...combination, p]);
    }
    if (next.length > MAX_MATH_RESULTS) return UNKNOWN;
    combinations = next;
  }
  return possible(...combinations.map((numbers) => fn(...numbers)));
}

function stringIncludes(text: string, needle: Value): Value {
  return flatMap(needle, (q) =>
    typeof q === "string" ? possible(text.includes(q)) : UNKNOWN,
  );
}

/** `true` if one element is only `q`, `false` if none can be. */
function arrayIncludes(elements: readonly Value[], needle: Value): Value {
  return flatMap(needle, (q) => {
    // Objects compare by identity, which values don't track.
    if (isObject(q)) return BOOLEAN;
    let maybe = false;
    for (const element of elements) {
      if (element === UNKNOWN) {
        maybe = true;
        continue;
      }
      const matches = [...element].filter(
        (e) => !isObject(e) && sameValueZero(e, q),
      );
      if (matches.length === element.size) return possible(true);
      if (matches.length > 0) maybe = true;
    }
    return maybe ? BOOLEAN : possible(false);
  });
}

function sameValueZero(a: Primitive, b: Primitive): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/**
 * A readable body: a prop default no site overrides, `const f = (…) => …`,
 * or `function`.
 */
function knownFunction(
  name: string,
  scope: EvalScope,
): FunctionNode | undefined {
  const { model, usage } = scope;
  let node: Node | null | undefined;
  if (model.props.has(name)) {
    if (usage.open || usage.props.has(passedAs(name, model))) return undefined;
    node = model.props.get(name);
  } else {
    const declaration = model.declarations.get(name);
    node =
      declaration === FUNCTION_DECLARATION
        ? model.functions.get(name)
        : declaration;
  }
  if (
    (node?.type === "ArrowFunctionExpression" ||
      node?.type === "FunctionExpression" ||
      node?.type === "FunctionDeclaration") &&
    !node.async &&
    !node.generator
  ) {
    return node;
  }
  return undefined;
}

/** Calls nested past this depth are unknown, so a long chain ends. */
const MAX_CALL_DEPTH = 8;
let callDepth = 0;

/**
 * Runs `fn` in `callee`, the module declaring it, with `args` read in
 * `caller`. Only `const`, `return`, and `if` around a lone `return`
 * are followed.
 */
function callValue(
  fn: FunctionNode,
  args: readonly Node[],
  caller: EvalScope,
  callee: EvalScope,
): Value {
  if (args.some((arg) => arg.type === "SpreadElement")) return UNKNOWN;
  const key = `call:${callee.model.key}:${fn.start}`;
  if (callee.pending.has(key) || callDepth >= MAX_CALL_DEPTH) return UNKNOWN;
  const values = args.map((arg) => evaluate(arg, caller));
  const memoKey = `${key}(${values.map(valueKey).join(",")})`;
  const memoized = caller.memo.get(memoKey);
  if (memoized !== undefined) return memoized;
  const result = runCall(fn, values, callee, key);
  caller.memo.set(memoKey, result);
  return result;
}

function runCall(
  fn: FunctionNode,
  values: readonly Value[],
  callee: EvalScope,
  key: string,
): Value {
  const outer = callee.locals;
  const locals = new Map(outer);
  callee.locals = locals;
  callee.pending.add(key);
  callDepth++;
  try {
    for (const [index, param] of fn.params.entries()) {
      const value = values[index] ?? UNDEFINED;
      if (!bindParameter(param, value, locals, callee)) return UNKNOWN;
    }
    if (fn.body.type !== "BlockStatement") {
      return evaluate(fn.body, callee);
    }
    let result = possible();
    for (const statement of fn.body.body) {
      switch (statement.type) {
        case "ReturnStatement":
          return join(result, returned(statement, callee));
        case "VariableDeclaration": {
          if (statement.kind !== "const") return UNKNOWN;
          for (const declarator of statement.declarations) {
            if (
              !declarator.init ||
              !bindParameter(
                declarator.id,
                evaluate(declarator.init, callee),
                locals,
                callee,
              )
            ) {
              return UNKNOWN;
            }
          }
          break;
        }
        case "IfStatement": {
          const consequent = loneReturn(statement.consequent);
          const alternate = statement.alternate
            ? loneReturn(statement.alternate)
            : null;
          if (!consequent || alternate === undefined) return UNKNOWN;
          const truth = truthOf(evaluate(statement.test, callee));
          if (truth !== "falsy") {
            result = join(result, returned(consequent, callee));
            if (truth === "truthy") return result;
          }
          // A `truthy` test already returned.
          if (alternate) return join(result, returned(alternate, callee));
          break;
        }
        default:
          return UNKNOWN;
      }
    }
    return join(result, UNDEFINED);
  } finally {
    callDepth--;
    callee.pending.delete(key);
    callee.locals = outer;
  }
}

function loneReturn(
  node: Node,
): Extract<Node, { type: "ReturnStatement" }> | undefined {
  if (node.type === "ReturnStatement") return node;
  if (node.type === "BlockStatement" && node.body.length === 1) {
    const [only] = node.body;
    if (only?.type === "ReturnStatement") return only;
  }
  return undefined;
}

function returned(
  statement: Extract<Node, { type: "ReturnStatement" }>,
  scope: EvalScope,
): Value {
  return statement.argument ? evaluate(statement.argument, scope) : UNDEFINED;
}

/**
 * `false` for patterns other than identifiers, defaults, and
 * named-property objects.
 */
function bindParameter(
  pattern: Node,
  value: Value,
  locals: Map<Binding, Value>,
  scope: EvalScope,
): boolean {
  switch (pattern.type) {
    case "Identifier": {
      const binding = scope.model.scopes.bindingOf(pattern);
      if (!binding) return false;
      // The body may change an object it's handed (`o.push(1)`) before
      // reading it again: some object, contents unknown.
      locals.set(binding, withoutContents(value));
      return true;
    }
    case "AssignmentPattern":
      return bindParameter(
        pattern.left,
        withDefault(value, pattern.right, scope),
        locals,
        scope,
      );
    case "ObjectPattern":
      for (const property of pattern.properties) {
        if (
          property.type !== "Property" ||
          property.computed ||
          property.key.type !== "Identifier"
        ) {
          return false;
        }
        const name = property.key.name;
        // Destructuring `null` or `undefined` throws: no value to bind.
        const part = flatMap(value, (p) =>
          isNullish(p) ? possible() : readProperty(p, name),
        );
        if (!bindParameter(property.value, part, locals, scope)) {
          return false;
        }
      }
      return true;
    default:
      return false;
  }
}

function evaluateMember(
  node: Extract<Node, { type: "MemberExpression" }>,
  scope: EvalScope,
): Value {
  const { object, property, computed, optional } = node;
  if (object.type === "Identifier") {
    if (
      object.name === "$$slots" &&
      !computed &&
      property.type === "Identifier"
    ) {
      const { usage } = scope;
      if (usage.open || usage.slotsUnknown) return UNKNOWN;
      return usage.slots.get(property.name) ?? UNDEFINED;
    }
    if (isPropsObject(object, scope)) {
      const key = memberKey(node);
      if (key === undefined) return UNKNOWN;
      const props = passedProps(scope, object.name);
      if (!props) return UNKNOWN;
      const prop = props.get(key);
      if (!prop) return UNDEFINED;
      return prop.maybeAbsent ? join(prop.value, UNDEFINED) : prop.value;
    }
  }
  if (object.type === "Super") return UNKNOWN;
  const target = evaluate(object, scope);
  if (
    optional &&
    target !== UNKNOWN &&
    target.size === 1 &&
    target.has(undefined)
  ) {
    return UNDEFINED;
  }
  const keys = computed
    ? propertyKeys(evaluate(property, scope))
    : property.type === "Identifier"
      ? [property.name]
      : undefined;
  if (keys === undefined) return UNKNOWN;
  // A known object's own properties and elements, a string's `length`;
  // anything else (`null.x` throws, a getter may run) is beyond this model.
  const destructures = DESTRUCTURING_READS.has(node);
  return flatMap(target, (p) => {
    if (optional && isNullish(p)) return UNDEFINED;
    if (destructures && isNullish(p)) return possible();
    let value = possible();
    for (const key of keys) value = join(value, readProperty(p, key));
    return value;
  });
}

/**
 * Keys as JS converts them (`obj[undefined]` reads `"undefined"`);
 * primitives only.
 */
function propertyKeys(value: Value): string[] | undefined {
  if (value === UNKNOWN) return undefined;
  const keys: string[] = [];
  for (const p of value) {
    if (isObject(p)) return undefined;
    keys.push(String(p));
  }
  return keys.length > 0 ? keys : undefined;
}

function objectShape(
  node: Extract<Node, { type: "ObjectExpression" }>,
  scope: EvalScope,
): Value {
  if (node.properties.length > MAX_SHAPE_SIZE) return possible(OBJECT);
  const props = new Map<string, Value>();
  for (const property of node.properties) {
    if (property.type !== "Property" || property.kind !== "init") {
      return possible(OBJECT);
    }
    const key = propertyName(property);
    if (key === undefined || key === "__proto__") return possible(OBJECT);
    props.set(key, evaluate(property.value, scope));
  }
  return possible(shape({ kind: "object", props }));
}
