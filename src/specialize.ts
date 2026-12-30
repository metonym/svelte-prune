/**
 * Rewrites a component's source for the values its call sites pass, using
 * the same evaluator as the CSS analysis so the two agree. Edits replace
 * exact node ranges of the original text; nothing is re-printed from
 * the AST.
 */
import {
  type AST,
  forEachChild,
  isReference,
  SKIP,
  skipTypeWrappers,
  valueVisitorKeys,
  walk,
} from "svelte-ast/walk";

import { type Node, parse } from "./ast";
import { componentMaps, selectedKeys } from "./component-maps";
import { isTopLevel } from "./component-model";
import {
  bindEach,
  builtinCall,
  type EvalScope,
  evaluate,
  isPropsObject,
  spreadProps,
} from "./evaluate";
import {
  concat,
  type MappedText,
  removeMatches,
  sliceOf,
  type Splice,
  splice,
} from "./mapped-text";
import { FOREIGN_ELEMENT, namespacesChanged } from "./namespaces";
import { listens } from "./usage";
import {
  isAlwaysNullish,
  isEmptyArray,
  isNeverNullish,
  isObject,
  isStructured,
  type Truth,
  truthOf,
  UNKNOWN,
  type Value,
} from "./values";

export type Specialization = {
  code: string;
  mapped: MappedText;
  /** Edits applied (nested edits inside a removed range aren't counted). */
  edits: number;
  dropped: number;
  /** `.svelte` imports nothing renders anymore. Lazy: it parses again. */
  unrendered: () => string[];
};

type Span = { start: number; end: number };

type Rewrite = (start: number, end: number) => MappedText;

type Edit = Span & {
  print: (rewrite: Rewrite) => MappedText | string;
  /** Not counted as an edit. */
  silences?: boolean;
};

type Statement = AST.Script["content"]["body"][number];

type CallNode = Extract<Node, { type: "CallExpression" }>;

const FOLDABLE = new Set([
  "Identifier",
  "MemberExpression",
  "ChainExpression",
  "LogicalExpression",
  "ConditionalExpression",
  "UnaryExpression",
  "BinaryExpression",
  "TemplateLiteral",
  "CallExpression",
]);

function isWritePosition(parent: Node | null, field: string): boolean {
  if (!parent) return false;
  switch (parent.type) {
    case "AssignmentExpression":
    case "ForInStatement":
    case "ForOfStatement":
      return field === "left";
    case "UpdateExpression":
      return field === "argument";
    case "VariableDeclarator":
      return field === "id";
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      return field === "params" || field === "id";
    case "CatchClause":
      return field === "param";
    case "ObjectPattern":
    case "ArrayPattern":
    case "RestElement":
    case "AssignmentPattern":
    case "ImportSpecifier":
    case "ExportSpecifier":
      return true;
    case "UnaryExpression":
      return parent.operator === "delete";
    // Keep callees, member objects (`this`) and template tags as written.
    case "CallExpression":
    case "NewExpression":
      return field === "callee";
    case "MemberExpression":
      return field === "object";
    case "TaggedTemplateExpression":
      return field === "tag" || field === "quasi";
    case "SnippetBlock":
    case "EachBlock":
    case "AwaitBlock":
      return field !== "expression";
    case "LabeledStatement":
      return field === "label";
    default:
      return false;
  }
}

// compat: Svelte finds a script's end, and whether it's TypeScript, by
// matching these in the file's text, inside string literals too.
const TAG_OPENER = /<(?=!--|\/?(?:script|style))/gi;

function literalText(value: Value): string | null {
  if (value === UNKNOWN || value.size !== 1) return null;
  const [p] = value;
  if (isObject(p)) return null;
  if (p === undefined) return "void 0";
  if (typeof p === "number") {
    if (
      !Number.isFinite(p) ||
      Object.is(p, -0) ||
      Math.abs(p) > Number.MAX_SAFE_INTEGER
    ) {
      return null;
    }
    return p < 0 ? `(${p})` : String(p);
  }
  return JSON.stringify(p).replace(TAG_OPENER, "\\x3C");
}

function shortCircuits(
  node: Extract<Node, { type: "LogicalExpression" }>,
  scope: EvalScope,
): boolean {
  const left = evaluate(node.left, scope);
  const truth = truthOf(left);
  return node.operator === "&&"
    ? truth === "falsy"
    : node.operator === "||"
      ? truth === "truthy"
      : isNeverNullish(left);
}

/**
 * Whether removing `node` is safe. Calls and member reads may run code
 * (getters), except, given `scope`, the few the evaluator models.
 */
function isPure(node: Node, scope?: EvalScope): boolean {
  switch (node.type) {
    case "Literal":
    case "Identifier":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    case "TemplateLiteral":
      return node.expressions.every((e) => isPure(e, scope));
    case "UnaryExpression":
      return node.operator !== "delete" && isPure(node.argument, scope);
    case "BinaryExpression":
      return isPure(node.left, scope) && isPure(node.right, scope);
    case "LogicalExpression":
      return (
        isPure(node.left, scope) &&
        // A left side that decides it: the right side never runs.
        ((scope !== undefined && shortCircuits(node, scope)) ||
          isPure(node.right, scope))
      );
    case "ConditionalExpression":
      return (
        isPure(node.test, scope) &&
        isPure(node.consequent, scope) &&
        isPure(node.alternate, scope)
      );
    case "ArrayExpression":
      return node.elements.every(
        (e) => !e || (e.type !== "SpreadElement" && isPure(e, scope)),
      );
    case "ObjectExpression":
      return node.properties.every(
        (p) =>
          p.type === "Property" &&
          !p.computed &&
          p.kind === "init" &&
          isPure(p.value, scope),
      );
  }
  const value = skipTypeWrappers(node);
  if (value !== node) return isPure(value, scope);
  if (!scope) return false;
  switch (node.type) {
    case "ThisExpression":
      return true;
    case "ChainExpression":
      return isPure(node.expression, scope);
    case "MemberExpression": {
      if (node.object.type === "Identifier" && node.object.name === "$$slots") {
        return !node.computed;
      }
      const literalKey = !node.computed || node.property.type === "Literal";
      // Svelte's prop objects are plain: reading one runs no getter.
      if (
        node.object.type === "Identifier" &&
        isPropsObject(node.object, scope) &&
        literalKey
      ) {
        return true;
      }
      const target = evaluate(node.object, scope);
      if (target === UNKNOWN || target.size === 0) return false;
      // Known objects' own properties and strings' `length` run no getter.
      const isLength =
        !node.computed &&
        node.property.type === "Identifier" &&
        node.property.name === "length";
      return (
        ((literalKey &&
          [...target].every(
            (p) => isStructured(p) || (typeof p === "string" && isLength),
          )) ||
          (node.optional === true && isAlwaysNullish(target))) &&
        isPure(node.object, scope)
      );
    }
    case "CallExpression": {
      const args = node.arguments.every(
        (a) => a.type !== "SpreadElement" && isPure(a, scope),
      );
      const { callee } = node;
      if (callee.type === "MemberExpression") {
        return (
          args &&
          builtinCall(node, scope) !== undefined &&
          isPure(callee.object, scope)
        );
      }
      return (
        callee.type === "Identifier" &&
        ["Boolean", "String", "getContext"].includes(callee.name) &&
        !scope.model.unknownNames.has(callee.name) &&
        args
      );
    }
    default:
      return false;
  }
}

/**
 * Instance-script `const d = createEventDispatcher()` names, imported
 * from `svelte`.
 */
function eventDispatchers(ast: AST.Root): Set<string> {
  const names = new Set<string>();
  const body = ast.instance?.content.body ?? [];
  const creators = new Set<string>();
  for (const statement of body) {
    if (
      statement.type === "ImportDeclaration" &&
      statement.source.value === "svelte"
    ) {
      for (const specifier of statement.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.imported.type === "Identifier" &&
          specifier.imported.name === "createEventDispatcher"
        ) {
          creators.add(specifier.local.name);
        }
      }
    }
  }
  if (creators.size === 0) return names;
  for (const statement of body) {
    if (statement.type !== "VariableDeclaration" || statement.kind !== "const")
      continue;
    for (const { id, init } of statement.declarations) {
      if (
        id.type === "Identifier" &&
        init?.type === "CallExpression" &&
        init.callee.type === "Identifier" &&
        creators.has(init.callee.name)
      ) {
        names.add(id.name);
      }
    }
  }
  return names;
}

function isElementNode(node: Node | null): boolean {
  return node?.type === "RegularElement" || node?.type === "SvelteElement";
}

function mayBeNullish(value: Value): boolean {
  return value === UNKNOWN || [...value].some((p) => p == null);
}

/** Names an element's `value={…}` reads (see the `Attribute` case above). */
function valueAttributeReads(ast: AST.Root): Set<string> {
  const names = new Set<string>();
  walk(ast.fragment, {
    enter(node, parent) {
      if (
        node.type !== "Attribute" ||
        node.name !== "value" ||
        !isElementNode(parent) ||
        node.value === true
      ) {
        return;
      }
      walk(node, {
        enter(inner, outer) {
          if (inner.type === "Identifier" && isReference(inner, outer)) {
            names.add(inner.name);
          }
        },
      });
      return SKIP;
    },
  });
  return names;
}

function isComponentNode(node: Node | null): boolean {
  return (
    node?.type === "Component" ||
    node?.type === "SvelteSelf" ||
    node?.type === "SvelteComponent"
  );
}

/** Every node the walk edits has offsets; only `Fragment` doesn't. */
function span(node: Node): Span {
  return node as unknown as Span;
}

/** HTML whitespace Svelte trims at a fragment's edges (not NBSP). */
const EDGE_WHITESPACE = /^[ \t\r\n]+|[ \t\r\n]+$/g;
const LEADING_COMMENTS = /^(?:<!--[\s\S]*?-->[ \t\r\n]*)+/;
const TRAILING_COMMENTS = /(?:[ \t\r\n]*<!--[\s\S]*?-->)+$/;
const COMMENT_GAPS = /(?<=-->)[ \t\r\n]+/g;
const GAPS_BEFORE_COMMENT = /[ \t\r\n]+(?=<!--)/g;
const ENDS_WITH_WHITESPACE = /[ \t\r\n]$/;
const STARTS_WITH_WHITESPACE = /^[ \t\r\n]/;
const ONLY_WHITESPACE = /^[ \t\r\n]*$/;
const PRESERVE_WHITESPACE = new Set(["pre", "textarea"]);

/** Elements whose own whitespace-only text children Svelte 5 drops. */
const DROPS_WHITESPACE = new Set([
  "select",
  "tr",
  "table",
  "tbody",
  "thead",
  "tfoot",
  "colgroup",
  "datalist",
]);

export type SpecializeOptions = {
  /**
   * Replaces an `{#if}` that renders nothing between whitespace (removing it
   * would merge the two). Not empty: Svelte 3/4 warn; not text: Svelte 5
   * rejects text in elements like `<colgroup>`.
   */
  emptyBlock?: string;
  /** Remove top-level declarations nothing reads after the edits. */
  dropUnused?: boolean;
  /**
   * Replace an `{#if}` whose only live branch is known with that branch's
   * content. Only Svelte 5 renders it identically: block boundaries decide
   * how Svelte 3/4 trim whitespace.
   */
  unwrap?: boolean;
  /** Debugging: apply only the top-level edits this accepts (by index). */
  editFilter?: (index: number, edit: { start: number; end: number }) => boolean;
};

export function specializeComponent(
  scope: EvalScope,
  options?: SpecializeOptions,
): Specialization {
  const { code, ast } = scope.model;
  const emptyBlock = options?.emptyBlock ?? "{#if false}<!---->{/if}";
  const unwrap = options?.unwrap ?? false;
  const edits: Edit[] = [];
  let preserveDepth = 0;
  const owners: Array<Node | null> = [];
  /** Unwrapping here would drop the whitespace the block held. */
  const keepsBlock = () => {
    const owner = owners.at(-1);
    return owner?.type === "RegularElement" && DROPS_WHITESPACE.has(owner.name);
  };

  const replace = (node: Node, text: string) => {
    const { start, end } = span(node);
    edits.push({ start, end, print: () => text });
  };

  const keepOnly = (node: Span, kept: Span) => {
    edits.push({
      start: node.start,
      end: node.end,
      print: (rewrite) => concat("(", rewrite(kept.start, kept.end), ")"),
    });
  };

  const valueAt = (node: Node) => evaluate(node, scope);

  function tryFold(node: Node, parent: Node | null, field: string): boolean {
    if (
      !FOLDABLE.has(skipTypeWrappers(node).type) ||
      isWritePosition(parent, field)
    ) {
      return false;
    }
    if (
      node.type === "Identifier" &&
      (node.name === "undefined" || !isReference(node, parent))
    ) {
      return false;
    }
    const text = literalText(valueAt(node));
    if (text === null || !isPure(node, scope)) return false;
    replace(node, text);
    return true;
  }

  /** `$$restProps`, or the rest of `$props()`, with no key at any site. */
  function isEmptyRest(node: Node): boolean {
    return (
      node.type === "Identifier" &&
      (node.name === "$$restProps" ||
        node.name === scope.model.restPropsName) &&
      isPropsObject(node, scope) &&
      spreadProps(node, scope)?.size === 0
    );
  }

  const dispatchers = eventDispatchers(scope.model.ast);

  /**
   * `dispatch(type, …)` from `createEventDispatcher()` with no listener for
   * any `type` it can take: it only evaluates its arguments. Only where its
   * result goes unused: it returns `true` in the browser, but nothing on
   * the server.
   */
  function unheardDispatch(node: Node): CallNode | undefined {
    if (
      dispatchers.size === 0 ||
      node.type !== "CallExpression" ||
      node.optional ||
      node.callee.type !== "Identifier" ||
      !dispatchers.has(node.callee.name) ||
      node.arguments.length === 0 ||
      node.arguments.some((argument) => argument.type === "SpreadElement")
    ) {
      return undefined;
    }
    const binding = scope.model.scopes.bindingOf(node.callee);
    if (!binding || !isTopLevel(binding, scope.model)) return undefined;
    const [argument] = node.arguments;
    if (!argument) return undefined;
    const type = valueAt(argument);
    if (
      type === UNKNOWN ||
      type.size === 0 ||
      [...type].some((p) => typeof p !== "string" || listens(scope.usage, p))
    ) {
      return undefined;
    }
    return node;
  }

  /** Replaces an unheard dispatch statement with its arguments' effects. */
  function dropDispatch(statement: Node, call: CallNode): void {
    const args = call.arguments;
    if (args.every((argument) => isPure(argument, scope))) {
      replace(statement, ";");
      return;
    }
    const first = args[0];
    const last = args.at(-1);
    // Not every argument is pure, so there is at least one.
    if (!first || !last) return;
    edits.push({
      start: call.start,
      end: call.end,
      print: (rewrite) =>
        concat("void (", rewrite(span(first).start, span(last).end), ")"),
    });
    for (const argument of args) visit(argument, call, "arguments");
  }

  function truthIfPure(test: Node): Truth {
    return isPure(test, scope) ? truthOf(valueAt(test)) : "either";
  }

  function visitChildren(node: Node): void {
    forEachChild(
      node,
      (child, field) => visit(child, node, field),
      valueVisitorKeys,
    );
  }

  function visit(node: Node, parent: Node | null, field: string): void {
    switch (node.type) {
      case "ImportDeclaration":
      case "BindDirective":
      case "LetDirective":
      case "ObjectPattern":
      case "ArrayPattern":
      case "RestElement":
      case "AssignmentPattern":
        return;

      // Folding the expression of `e;` could turn it into a directive
      // prologue (`"use strict";`); only fold inside it.
      case "ExpressionStatement": {
        const call = unheardDispatch(node.expression);
        if (call) dropDispatch(node, call);
        else visitChildren(node.expression);
        return;
      }

      // `$: dispatch("change", value)` with no listener: no effect at all.
      case "LabeledStatement": {
        const { body } = node;
        const call =
          node.label.name === "$" &&
          parent?.type === "Program" &&
          body.type === "ExpressionStatement"
            ? unheardDispatch(body.expression)
            : undefined;
        if (call && call.arguments.every((a) => isPure(a, scope))) {
          replace(node, "");
          return;
        }
        break;
      }

      case "LogicalExpression": {
        if (tryFold(node, parent, field)) return;
        const { left, right, operator } = node;
        const value = valueAt(left);
        const truth = truthOf(value);
        if (
          (operator === "&&" && truth === "falsy") ||
          (operator === "||" && truth === "truthy") ||
          (operator === "??" && isNeverNullish(value))
        ) {
          // Never evaluated: its value can't matter.
          replace(right, "void 0");
          visit(left, node, "left");
        } else if (
          isPure(left, scope) &&
          ((operator === "&&" && truth === "truthy") ||
            (operator === "||" && truth === "falsy") ||
            (operator === "??" && isAlwaysNullish(value)))
        ) {
          keepOnly(node, right);
          visit(right, node, "right");
        } else {
          visitChildren(node);
        }
        return;
      }

      case "ConditionalExpression": {
        if (tryFold(node, parent, field)) return;
        const truth = truthOf(valueAt(node.test));
        if (truth === "either") break;
        const [liveField, deadField] =
          truth === "truthy"
            ? (["consequent", "alternate"] as const)
            : (["alternate", "consequent"] as const);
        const live = node[liveField];
        if (isPure(node.test, scope)) {
          keepOnly(node, live);
        } else {
          replace(node[deadField], "void 0");
          visit(node.test, node, "test");
        }
        visit(live, node, liveField);
        return;
      }

      case "IfStatement": {
        const truth = truthIfPure(node.test);
        if (truth === "either") break;
        const liveField = truth === "truthy" ? "consequent" : "alternate";
        const live = node[liveField];
        edits.push({
          start: node.start,
          end: node.end,
          print: (rewrite) => (live ? rewrite(live.start, live.end) : ";"),
        });
        if (live) visit(live, node, liveField);
        return;
      }

      case "IfBlock":
        visitIfChain(node, parent);
        return;

      // A rest object no site passes a key to is empty: spreading it adds
      // nothing. Not on an element: a spread there decides how Svelte
      // renders its attributes (in what order, and an empty `class`).
      case "SpreadAttribute":
        if (isComponentNode(parent) && isEmptyRest(node.expression)) {
          replace(node, "");
          return;
        }
        break;

      case "SpreadElement": {
        if (
          parent?.type !== "ObjectExpression" ||
          !isEmptyRest(node.argument)
        ) {
          break;
        }
        // The comma goes with it.
        const { properties } = parent;
        const i = properties.indexOf(node);
        const next = properties[i + 1];
        const previous = properties[i - 1];
        const start = next ? node.start : (previous?.end ?? node.start);
        // Alone, a trailing comma would leave `{ , }`.
        const last = previous ? node.end : parent.end - 1;
        const end = next?.start ?? last;
        edits.push({ start, end, print: () => "" });
        return;
      }

      // A bare `on:click` hands the event to the component's listeners:
      // with none, it does nothing. A modifier on an element still runs.
      case "OnDirective":
        if (
          node.expression === null &&
          !listens(scope.usage, node.name) &&
          (node.modifiers.length === 0 || isComponentNode(parent))
        ) {
          replace(node, "");
        }
        return;

      case "ObjectExpression": {
        // Entries no `this` can select go, and so do their imports.
        const map = componentMaps(scope.model).get(node);
        const keys = map && selectedKeys(map, scope);
        if (
          !(map && keys) ||
          [...map.entries.keys()].every((key) => keys.has(key))
        ) {
          break;
        }
        const kept = [...map.properties]
          .filter(([key]) => keys.has(key))
          .map(([, property]) => property);
        edits.push({
          start: node.start,
          end: node.end,
          print: (rewrite) =>
            kept.length === 0
              ? "{}"
              : concat(
                  "{ ",
                  ...kept.flatMap((property, i) => [
                    ...(i > 0 ? [", "] : []),
                    rewrite(property.start, property.end),
                  ]),
                  " }",
                ),
        });
        return;
      }

      case "EachBlock": {
        if (
          isPure(node.expression, scope) &&
          isEmptyArray(valueAt(node.expression))
        ) {
          const printOnly = printOnlyFor(node, parent);
          const { fallback } = node;
          if (fallback) visit(fallback, node, "fallback");
          edits.push({
            start: node.start,
            end: node.end,
            print: (rewrite) => printOnly(rewrite, fallback),
          });
          return;
        }
        visit(node.expression, node, "expression");
        const unbind = bindEach(node, scope);
        try {
          if (node.key) visit(node.key, node, "key");
          visit(node.body, node, "body");
        } finally {
          unbind();
        }
        if (node.fallback) visit(node.fallback, node, "fallback");
        return;
      }

      case "ClassDirective": {
        const truth = truthIfPure(node.expression);
        if (truth === "falsy") {
          replace(node, "");
          return;
        }
        if (truth === "truthy" && node.expression.type !== "Literal") {
          replace(node, `class:${node.name}={true}`);
          return;
        }
        break;
      }

      case "Attribute": {
        const { value } = node;
        // An element's `value={x}` that may be nullish stays as written:
        // Svelte skips an initial nullish `value` it reads from state, but
        // writes a literal one as `""` (an `<option>` then loses its text
        // as its value, a checkbox submits `""`, not `"on"`).
        if (
          node.name === "value" &&
          isElementNode(parent) &&
          value !== true &&
          !Array.isArray(value) &&
          mayBeNullish(valueAt(value.expression))
        ) {
          return;
        }
        // `{kind}` shorthand: expand it while folding, or leave it alone.
        if (
          value !== true &&
          !Array.isArray(value) &&
          code[node.start] === "{" &&
          value.expression.type === "Identifier"
        ) {
          const text = literalText(valueAt(value.expression));
          if (text !== null) replace(node, `${node.name}={${text}}`);
          return;
        }
        break;
      }

      case "Property": {
        if (
          parent?.type === "ObjectExpression" &&
          node.shorthand &&
          node.value.type === "Identifier"
        ) {
          const text = literalText(valueAt(node.value));
          if (text !== null) {
            replace(node, `${node.value.name}: ${text}`);
            return;
          }
        }
        break;
      }

      case "Fragment":
        owners.push(parent);
        visitChildren(node);
        owners.pop();
        return;

      case "RegularElement":
        if (PRESERVE_WHITESPACE.has(node.name)) {
          preserveDepth++;
          visitChildren(node);
          preserveDepth--;
          return;
        }
        break;

      default:
        if (tryFold(node, parent, field)) return;
    }

    visitChildren(node);
  }

  function fragmentText(
    rewrite: Rewrite,
    fragment: AST.Fragment | null | undefined,
  ): MappedText {
    const nodes = fragment?.nodes ?? [];
    const first = nodes[0];
    const last = nodes.at(-1);
    return first && last ? rewrite(first.start, last.end) : concat();
  }

  /** Prints `block` as only ever rendering one fragment (or `emptyBlock`). */
  function printOnlyFor(
    block: AST.IfBlock | AST.EachBlock,
    parent: Node | null,
  ) {
    const siblings = parent?.type === "Fragment" ? parent.nodes : [];
    const index = siblings.indexOf(block);
    const before = siblings[index - 1];
    const after = siblings[index + 1];
    // At a fragment's start, Svelte trims leading whitespace; a block there
    // keeps the whitespace after it from being trimmed.
    const whitespaceBefore =
      index === 0 ||
      (before?.type === "Text" && ENDS_WITH_WHITESPACE.test(before.data)) ||
      (index === 1 &&
        before?.type === "Text" &&
        ONLY_WHITESPACE.test(before.data));
    const whitespaceAfter =
      index === siblings.length - 1 ||
      (after?.type === "Text" && STARTS_WITH_WHITESPACE.test(after.data));
    const placeholder =
      preserveDepth > 0 || (whitespaceBefore && whitespaceAfter)
        ? emptyBlock
        : "";
    const trim = preserveDepth === 0;
    const keep = keepsBlock();

    return (
      rewrite: Rewrite,
      fragment: AST.Fragment | null | undefined,
    ): MappedText | string => {
      const content = fragmentText(rewrite, fragment);
      if (content.text.replace(EDGE_WHITESPACE, "") === "") return placeholder;
      // Svelte 3/4 trim whitespace by block boundaries; `{@const}`, `{let}`,
      // `{const}` and `{#snippet}` are scoped to their branch.
      if (
        !unwrap ||
        keep ||
        fragment?.nodes.some(
          (child) =>
            child.type === "ConstTag" ||
            child.type === "DeclarationTag" ||
            child.type === "SnippetBlock",
        )
      ) {
        return concat("{#if true}", content, "{/if}");
      }
      // Svelte 5 trims through edge comments (like `svelte-ignore`) inside a
      // block, so the whitespace between them goes too.
      if (!trim) return content;
      let trimmed = removeMatches(content, EDGE_WHITESPACE);
      const leading = LEADING_COMMENTS.exec(trimmed.text);
      if (leading) {
        trimmed = removeMatches(trimmed, COMMENT_GAPS, 0, leading[0].length);
      }
      const trailing = TRAILING_COMMENTS.exec(trimmed.text);
      if (trailing) {
        trimmed = removeMatches(trimmed, GAPS_BEFORE_COMMENT, trailing.index);
      }
      return trimmed;
    };
  }

  function visitIfChain(block: AST.IfBlock, parent: Node | null): void {
    type Branch = { test: AST.IfBlock["test"]; body: AST.Fragment };
    const branches: Branch[] = [];
    let current = block;
    for (;;) {
      branches.push({ test: current.test, body: current.consequent });
      const next =
        current.alternate?.nodes.length === 1
          ? current.alternate.nodes[0]
          : undefined;
      if (next?.type !== "IfBlock" || !next.elseif) break;
      current = next;
    }
    let elseBody = current.alternate;

    const kept: Branch[] = [];
    let changed = false;
    for (const branch of branches) {
      const truth = truthIfPure(branch.test);
      if (truth === "falsy") {
        changed = true;
        continue;
      }
      if (truth === "truthy") {
        changed = changed || branch !== branches.at(-1) || elseBody !== null;
        elseBody = branch.body;
        break;
      }
      kept.push(branch);
    }

    for (const branch of kept) {
      visit(branch.test, block, "test");
      visit(branch.body, block, "consequent");
    }
    if (elseBody) visit(elseBody, block, "alternate");
    if (!changed && kept.length > 0) return;

    // Children leave `preserveDepth` and `owners` as they found them.
    const printOnly = printOnlyFor(block, parent);
    edits.push({
      start: block.start,
      end: block.end,
      print: (rewrite) => {
        if (kept.length === 0) return printOnly(rewrite, elseBody);
        const parts: Array<MappedText | string> = [];
        for (const [i, { test, body }] of kept.entries()) {
          parts.push(
            `{${i === 0 ? "#if" : ":else if"} `,
            rewrite(test.start, test.end),
            "}",
            fragmentText(rewrite, body),
          );
        }
        if (elseBody && elseBody.nodes.length > 0) {
          parts.push("{:else}", fragmentText(rewrite, elseBody));
        }
        return concat(...parts, "{/if}");
      },
    });
  }

  if (ast.module) visit(ast.module, null, "module");
  if (ast.instance) visit(ast.instance, null, "instance");
  visit(ast.fragment, null, "fragment");

  // Removed markup can leave a `<style>` selector unused. The mark goes
  // right after the last markup: before `<style>`, Svelte 3/4 would render
  // the whitespace between them.
  const { css } = ast;
  const lastMarkup = ast.fragment.nodes
    .filter(
      (node) => !(node.type === "Text" && ONLY_WHITESPACE.test(node.data)),
    )
    .at(-1);
  if (css && lastMarkup && lastMarkup.end <= css.start && edits.length > 0) {
    edits.push({
      start: lastMarkup.end,
      end: lastMarkup.end,
      print: () => ignoreUnusedCss(scope.svelteMajor),
      silences: true,
    });
  }

  // Outermost edit wins; an edit's printer rewrites what's inside it.
  const sorted = [...edits]
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((edit, i) => options?.editFilter?.(i, edit) ?? true);
  let applied = 0;
  const rewrite: Rewrite = (start, end) => {
    const parts: Array<MappedText | string> = [];
    let cursor = start;
    for (const edit of sorted) {
      if (edit.start < cursor || edit.end > end || edit.start >= end) continue;
      parts.push(sliceOf(code, cursor, edit.start), edit.print(rewrite));
      cursor = edit.end;
      if (!edit.silences) applied++;
    }
    parts.push(sliceOf(code, cursor, end));
    return concat(...parts);
  };

  const folded = rewrite(0, code.length);
  let parsed = folded.text === code ? ast : undefined;
  // Unwrapping a block, or removing the branch with a fragment's only HTML,
  // can change the namespace Svelte infers for it. Without unwrapping, or
  // else not at all.
  if (applied > 0 && FOREIGN_ELEMENT.test(code)) {
    parsed = parse(folded.text, { comments: false, css: false });
    if (namespacesChanged(ast, parsed, folded)) {
      return unwrap
        ? specializeComponent(scope, { ...options, unwrap: false })
        : unchanged(code);
    }
  }
  const { mapped, dropped } = cleanUp(
    folded,
    options?.dropUnused !== false,
    applied > 0,
    parsed,
    removablePropsOf(scope),
  );
  let unrendered: string[] | undefined;
  return {
    code: mapped.text,
    mapped,
    edits: applied,
    dropped,
    unrendered: () => {
      unrendered ??= applied > 0 ? unrenderedImports(mapped.text) : [];
      return unrendered;
    },
  };
}

function unchanged(code: string): Specialization {
  return {
    code,
    mapped: sliceOf(code, 0, code.length),
    edits: 0,
    dropped: 0,
    unrendered: () => [],
  };
}

function unrenderedImports(code: string): string[] {
  const ast = parse(code, { comments: false, css: false });
  const imports = new Map<string, string[]>();
  for (const script of [ast.module, ast.instance]) {
    for (const statement of script?.content.body ?? []) {
      if (
        statement.type === "ImportDeclaration" &&
        typeof statement.source.value === "string" &&
        statement.source.value.endsWith(".svelte")
      ) {
        const { value } = statement.source;
        imports.set(value, [
          ...(imports.get(value) ?? []),
          ...statement.specifiers.map((specifier) => specifier.local.name),
        ]);
      }
    }
  }
  if (imports.size === 0) return [];

  const used = new Set<string>();
  walk(ast, {
    enter(node, parent) {
      if (node.type === "ImportDeclaration") return SKIP;
      if (node.type === "Component")
        used.add(node.name.split(".")[0] ?? node.name);
      if (node.type === "Identifier" && isReference(node, parent)) {
        used.add(node.name);
      }
    },
  });
  return [...imports]
    .filter(([, locals]) => !locals.some((local) => used.has(local)))
    .map(([source]) => source);
}

function bump(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
}

/**
 * Reads of each name, except `owned` nodes. `propReads` counts `owned`
 * too, but not `export { a }`, which keeps `a` declared without
 * reading it.
 */
function countReads(
  ast: Node,
  owned: ReadonlySet<Node>,
  propReads?: Map<string, number>,
): Map<string, number> {
  const reads = new Map<string, number>();
  const count = (counts: Map<string, number>, name: string) => {
    bump(counts, name);
    // `$store` reads `store`.
    if (name.startsWith("$") && !name.startsWith("$$")) {
      bump(counts, name.slice(1));
    }
  };
  walk(ast, {
    enter(node, parent, key) {
      if (
        node.type === "Identifier" &&
        !isDeclaredName(parent, key) &&
        isReference(node, parent)
      ) {
        if (!owned.has(node)) count(reads, node.name);
        if (propReads && parent?.type !== "ExportSpecifier") {
          count(propReads, node.name);
        }
      }
      // Directive names may have no Identifier of their own. An action,
      // transition or animation names the function it runs (`use:tip`,
      // `use:actions.tip`), which only the browser calls: SSR never shows
      // one missing.
      if (
        node.type === "ClassDirective" ||
        node.type === "BindDirective" ||
        node.type === "LetDirective" ||
        node.type === "StyleDirective" ||
        node.type === "UseDirective" ||
        node.type === "TransitionDirective" ||
        node.type === "AnimateDirective"
      ) {
        const name = node.name.split(".")[0] ?? node.name;
        bump(reads, name);
        if (propReads) bump(propReads, name);
      }
    },
  });
  return reads;
}

function isDeclaredName(parent: Node | null, key: string | null): boolean {
  switch (parent?.type) {
    case "VariableDeclarator":
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
      return key === "id";
    default:
      return false;
  }
}

/**
 * Svelte 3/4 read the dashed code. Svelte 5 in runes mode warns about it
 * and reads no further, so both go only where the version isn't known.
 */
function ignoreUnusedCss(svelteMajor: number | undefined): string {
  const dashed =
    svelteMajor === undefined || svelteMajor < 5 ? "css-unused-selector " : "";
  return `<!-- svelte-ignore ${dashed}css_unused_selector -->`;
}

const IGNORE_UNUSED_PROP =
  "// svelte-ignore unused-export-let export_let_unused\n  ";

/**
 * Props nothing reads anymore that stay declared get `svelte-ignore`: one
 * a call site passes would land in `$$restProps`, and one outside the call
 * sites may be passed or read (see `removablePropsOf`).
 */
function unusedPropMarks(
  statements: readonly Statement[],
  reads: ReadonlyMap<string, number>,
): number[] {
  // Svelte 5 reports `let a; export { a as b }` at the `let`, Svelte 3/4
  // at the export: mark both.
  const declaredAt = new Map<string, number>();
  for (const statement of statements) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.type === "Identifier") {
        declaredAt.set(declarator.id.name, statement.start);
      }
    }
  }
  const marks = new Set<number>();
  for (const statement of statements) {
    if (statement.type !== "ExportNamedDeclaration" || statement.source) {
      continue;
    }
    const { declaration } = statement;
    const names = !declaration
      ? statement.specifiers.map((specifier) => specifier.local)
      : declaration.type === "VariableDeclaration" && declaration.kind === "let"
        ? declaration.declarations.map((declarator) => declarator.id)
        : [];
    for (const name of names) {
      if (name.type !== "Identifier" || reads.has(name.name)) continue;
      marks.add(statement.start);
      const declared = declaredAt.get(name.name);
      if (declared !== undefined) marks.add(declared);
    }
  }
  return [...marks];
}

/** `cleanUp`'s removal of unread declarations on its own, for tests. */
export function dropUnusedDeclarations(source: string): {
  code: string;
  dropped: number;
} {
  const { mapped, dropped } = cleanUp(
    sliceOf(source, 0, source.length),
    true,
    false,
  );
  return { code: mapped.text, dropped };
}

type Candidate = {
  name: string;
  statement: Statement;
  /** The declared name and `$:` label: not reads. */
  own: readonly Node[];
};

/**
 * Which unread props may go, by local name. Nothing outside the call sites
 * may pass or read them (open usage keeps all), and one a site passes
 * stays declared where the component reads `$$restProps` or `$$props`, or
 * it would land in them.
 */
function removablePropsOf(scope: EvalScope): PropRules {
  const { model, usage } = scope;
  if (usage.open || model.customElement) return NO_PROP_RULES;
  const passed = (name: string) =>
    usage.props.has(model.propNames.get(name) ?? name);
  // A prop an element's `value` reads stays one: Svelte would write a
  // local's initial `undefined` as `""` (see `valueAttributeReads`).
  const values = valueAttributeReads(model.ast);
  const local = (name: string) => !passed(name) && !values.has(name);
  if (!REST_PROPS.test(model.code)) return { removable: () => true, local };
  return { removable: local, local };
}

/**
 * `removable`: an unread prop may go. `local`: no call site passes or
 * binds the prop, so it's state the component holds, and `export let` can
 * be `let`.
 */
type PropRules = {
  removable: (name: string) => boolean;
  local: (name: string) => boolean;
};

const NO_PROP_RULES: PropRules = {
  removable: () => false,
  local: () => false,
};

/**
 * `export let a = 1, b;` whose every name `local` accepts: the `export `
 * to drop.
 */
function localPropExport(
  statement: Statement,
  local: (name: string) => boolean,
): Splice | undefined {
  if (
    statement.type !== "ExportNamedDeclaration" ||
    statement.declaration?.type !== "VariableDeclaration" ||
    statement.declaration.kind !== "let" ||
    !statement.declaration.declarations.every(
      ({ id }) => id.type === "Identifier" && local(id.name),
    )
  ) {
    return undefined;
  }
  return { start: statement.start, end: statement.declaration.start };
}

const REST_PROPS = /\$\$(?:restProps|props)\b/;

/** `export let name = init`, alone in its statement, with a pure `init`. */
function removableProp(
  statement: Statement,
  removable: (name: string) => boolean,
): Candidate | undefined {
  if (
    statement.type !== "ExportNamedDeclaration" ||
    statement.declaration?.type !== "VariableDeclaration" ||
    statement.declaration.kind !== "let" ||
    statement.declaration.declarations.length !== 1
  ) {
    return undefined;
  }
  const [declarator] = statement.declaration.declarations;
  if (!declarator) return undefined;
  const { id, init } = declarator;
  if (id.type !== "Identifier" || !removable(id.name)) return undefined;
  if (init && !isPure(init)) return undefined;
  return { name: id.name, statement, own: [id] };
}

function removableDeclarations(
  statements: readonly Statement[],
  removableProps: (name: string) => boolean,
): Candidate[] {
  // Assigning a prop can update a parent's `bind:`, and assigning
  // `$store` sets the store: never "unused".
  const props = new Set<string>();
  for (const statement of statements) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (statement.declaration?.type === "VariableDeclaration") {
      for (const declarator of statement.declaration.declarations) {
        if (declarator.id.type === "Identifier") props.add(declarator.id.name);
      }
    }
    for (const specifier of statement.specifiers) {
      if (specifier.local.type === "Identifier") {
        props.add(specifier.local.name);
      }
    }
  }
  const removable = (name: string) =>
    !props.has(name) && !(name.startsWith("$") && !name.startsWith("$$"));
  // TypeScript overload signatures name the function they precede: removing
  // only the implementation would leave them dangling.
  const overloaded = new Set<string>();
  for (const statement of statements) {
    const node = statement as unknown as { type: string; id?: Node | null };
    if (node.type === "TSDeclareFunction" && node.id?.type === "Identifier") {
      overloaded.add(node.id.name);
    }
  }

  const candidates: Candidate[] = [];
  for (const statement of statements) {
    const prop = removableProp(statement, removableProps);
    if (prop) {
      candidates.push(prop);
    } else if (
      statement.type === "LabeledStatement" &&
      statement.label.name === "$" &&
      statement.body.type === "ExpressionStatement"
    ) {
      const { expression } = statement.body;
      if (
        expression.type === "AssignmentExpression" &&
        expression.operator === "=" &&
        expression.left.type === "Identifier" &&
        removable(expression.left.name) &&
        isPure(expression.right)
      ) {
        candidates.push({
          name: expression.left.name,
          statement,
          own: [expression.left, statement.label],
        });
      }
    } else if (
      statement.type === "VariableDeclaration" &&
      statement.declarations.length === 1
    ) {
      const [declarator] = statement.declarations;
      if (
        declarator?.id.type === "Identifier" &&
        removable(declarator.id.name) &&
        (!declarator.init || isPure(declarator.init))
      ) {
        const { id } = declarator;
        candidates.push({ name: id.name, statement, own: [id] });
      }
    } else if (
      statement.type === "FunctionDeclaration" &&
      statement.id &&
      removable(statement.id.name) &&
      !overloaded.has(statement.id.name)
    ) {
      // Declaring a function runs nothing: once nothing calls it, the
      // helpers it reaches (and their imports) can go too.
      candidates.push({
        name: statement.id.name,
        statement,
        own: [statement.id],
      });
    }
  }
  return candidates;
}

function subtractReads(
  reads: Map<string, number>,
  removed: ReadonlyMap<string, number>,
): void {
  for (const [name, count] of removed) {
    const left = (reads.get(name) ?? 0) - count;
    if (left > 0) reads.set(name, left);
    else reads.delete(name);
  }
}

/**
 * With `drop`, removes unread top-level declarations with pure
 * initializers (Svelte compiles `$:` into effects a minifier must keep)
 * and the unread props `props` accepts, and declares the props no call
 * site passes as plain `let`s; with `silence`, marks the unread
 * props left.
 */
function cleanUp(
  input: MappedText,
  drop: boolean,
  silence: boolean,
  parsed?: AST.Root,
  props: PropRules = NO_PROP_RULES,
): { mapped: MappedText; dropped: number } {
  if (!drop && !silence) return { mapped: input, dropped: 0 };
  const ast = parsed ?? parse(input.text, { comments: false, css: false });
  const statements = ast.instance?.content.body ?? [];
  const candidates = drop
    ? removableDeclarations(statements, props.removable)
    : [];
  // A declaration's own reads (`$: x = x + 1`) count.
  const owned = new Set(candidates.flatMap((candidate) => candidate.own));
  const propReads = silence ? new Map<string, number>() : undefined;
  const reads = countReads(ast, owned, propReads);

  const removed: Candidate[] = [];
  let remaining = candidates;
  for (;;) {
    const unused = remaining.filter((candidate) => !reads.has(candidate.name));
    if (unused.length === 0) break;
    for (const candidate of unused) {
      removed.push(candidate);
      const removedPropReads = propReads && new Map<string, number>();
      subtractReads(
        reads,
        countReads(candidate.statement, owned, removedPropReads),
      );
      if (propReads && removedPropReads) {
        subtractReads(propReads, removedPropReads);
      }
    }
    remaining = remaining.filter((candidate) => !unused.includes(candidate));
  }

  const edits: Splice[] = removed.map(({ statement }) => ({
    start: statement.start,
    end: statement.end,
  }));
  const gone = new Set(removed.map(({ statement }) => statement.start));
  if (drop) {
    for (const statement of statements) {
      if (gone.has(statement.start)) continue;
      const exported = localPropExport(statement, props.local);
      if (exported) {
        edits.push(exported);
        gone.add(statement.start);
      }
    }
  }
  for (const start of propReads ? unusedPropMarks(statements, propReads) : []) {
    if (!gone.has(start)) {
      edits.push({ start, end: start, text: IGNORE_UNUSED_PROP });
    }
  }
  edits.sort((a, b) => a.start - b.start);
  return { mapped: splice(input, edits), dropped: removed.length };
}
