/**
 * Prunes a library's stylesheets for what the app can render: a rule goes
 * when every selector in it needs a class the library's stylesheets define
 * that nothing can render. Classes the stylesheets don't define (the app's
 * own, Svelte's scoping hashes, other packages') never remove a rule.
 */
import { globSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { filterCss } from "caligula";
import { type ParsedSelector, parseSelectorList } from "caligula/selector";

import { libraryCheck, recheckLibraryFiles } from "./file-checks";
import {
  classTokensOf,
  isPrefixToken,
  type LibrarySpec,
} from "./library-paths";
import { requirePackageDir } from "./package";
import { SveltePruneError } from "./util";

type PrunedStyles = {
  css: string;
  /** Rules removed whole, `@keyframes` included. */
  rules: number;
  /** Selectors removed from rules that stay. */
  selectors: number;
  /** Custom property declarations removed. */
  declarations: number;
};

/** Removes the rules of `css` that need a class nothing can render. */
export type StylePruner = (css: string) => PrunedStyles;

/**
 * The files `stylesheets` name, each `"<package>/<path>"` with `*` within
 * a segment.
 */
export function stylesheetFiles(
  stylesheets: readonly string[],
  projectRoot: string,
): string[] {
  const files = new Set<string>();
  for (const stylesheet of stylesheets) {
    const parts = stylesheet.split("/");
    const nameLength = stylesheet.startsWith("@") ? 2 : 1;
    const name = parts.slice(0, nameLength).join("/");
    const rest = parts.slice(nameLength).join("/");
    if (!rest) {
      throw new SveltePruneError(
        "SP_STYLESHEET_NOT_IN_PACKAGE",
        `\`styles.stylesheets\` names "${stylesheet}", not a file in a package.`,
      );
    }
    const dir = requirePackageDir(name, projectRoot);
    const found = rest.includes("*")
      ? globSync(rest, { cwd: dir })
      : [rest].filter((file) => {
          try {
            readFileSync(path.join(dir, file));
            return true;
          } catch {
            return false;
          }
        });
    if (found.length === 0) {
      throw new SveltePruneError(
        "SP_STYLESHEET_NOT_FOUND",
        `\`styles.stylesheets\` names "${stylesheet}", which matches no file.`,
      );
    }
    for (const file of found) files.add(path.join(dir, file));
  }
  return [...files];
}

/** What a library's stylesheets define, of what the pruner may remove. */
type Defined = {
  /** Classes their selectors name, required or negated. */
  classes: Set<string>;
  /** Custom properties they declare (`--x`). */
  properties: Set<string>;
  /** `@keyframes` names. */
  keyframes: Set<string>;
};

function newDefined(): Defined {
  return { classes: new Set(), properties: new Set(), keyframes: new Set() };
}

const KEYFRAMES = /^(?:-[a-z]+-)?keyframes$/i;

/** Adds what `css` defines to `into`. */
function definedIn(css: string, into: Defined): void {
  filterCss(css, {
    discardEmpty: false,
    rule: ({ parsed }) => {
      for (const selector of parsed) {
        for (const { classes, negated } of selector.compounds) {
          for (const cls of classes) into.classes.add(cls);
          for (const cls of negated) into.classes.add(cls);
        }
      }
    },
    atRule: ({ name, params }) => {
      if (KEYFRAMES.test(name)) into.keyframes.add(unquote(params.trim()));
    },
    decl: ({ prop }) => {
      if (prop.startsWith("--")) into.properties.add(prop);
    },
  });
}

/** Every class `css`'s selectors name, required or negated. */
export function definedClasses(css: string, into: Set<string>): void {
  const defined = newDefined();
  definedIn(css, defined);
  for (const cls of defined.classes) into.add(cls);
}

const QUOTED = /^(["']).*\1$/;

function unquote(text: string): string {
  return QUOTED.test(text) ? text.slice(1, -1) : text;
}

/** What may read a custom property or `@keyframes` from outside the CSS. */
type ExternalReads = {
  /**
   * Whether a word (`[\w-]+`, `--x` included) is in the app's files or
   * the library's sources.
   */
  hasWord: (word: string) => boolean;
  /**
   * Custom property prefixes a source builds names from (`--tone-`
   * in `` `--tone-${t}` ``).
   */
  propertyPrefixes: string[];
};

/** What one source may read: its words, and the prefixes it builds. */
type SourceReads = { words: Set<string>; propertyPrefixes: string[] };

const WORD = /[\w-]+/g;
/**
 * `--tone-` before `${…}` or a quote and `+`: a name built at runtime. Not
 * after a word character, `-` or `!`: that's the end of a class
 * (`` `x--btn--${kind}` ``) or an HTML comment (`` `<!--${id}-->` ``,
 * which Svelte's server runtime writes), not a property name.
 */
const BUILT_PROPERTY = /(?<![\w!-])(--[\w-]*)(?:\$\{|["'`]\s*\+)/g;

// `--tone-` as the name `setProperty` or `removeProperty` takes: a
// property a script only sets inline needs no declaration, since the
// inline value stands alone and any read keeps the declaration anyway.
// Matches minified code too (`"--tone-"+t`).
const WRITTEN_PROPERTY = /\.(?:set|remove)Property\(\s*[`'"](--[\w-]*)/g;

/** Adds what `code` may read to `into`. */
function readsIn(code: string, into: SourceReads): void {
  const reads = code.replace(WRITTEN_PROPERTY, (write: string, name: string) =>
    write.slice(0, -name.length),
  );
  for (const [word] of reads.matchAll(WORD)) into.words.add(word);
  for (const [, prefix] of reads.matchAll(BUILT_PROPERTY)) {
    if (prefix !== undefined) into.propertyPrefixes.push(prefix);
  }
}

const VAR_READ = /var\(\s*(--[\w-]+)/g;
// `@container` and `if()` take `style(--mode: dark)`, so it's a read too.
const STYLE_QUERY = /\bstyle\(.*/is;
const PROPERTY = /--[\w-]+/g;
const MAX_PASSES = 8;

/**
 * Removes the custom properties `defined` declares that nothing reads (no
 * `var()` or `style()` left in `css`, nothing in `external`), until none
 * is left, and the `@keyframes` it defines that no declaration left names.
 * Returns the CSS and what it removed.
 */
function pruneUnread(
  css: string,
  defined: Defined,
  external: ExternalReads,
): { css: string; rules: number; declarations: number } {
  const readOutside = (property: string) =>
    external.hasWord(property) ||
    external.propertyPrefixes.some((prefix) => property.startsWith(prefix));
  let rules = 0;
  let declarations = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const read = new Set<string>();
    const words = new Set<string>();
    const scan = (text: string) => {
      for (const [, property] of text.matchAll(VAR_READ))
        if (property !== undefined) read.add(property);
      const [query = ""] = STYLE_QUERY.exec(text) ?? [];
      for (const [property] of query.matchAll(PROPERTY)) read.add(property);
      for (const [word] of text.matchAll(WORD)) words.add(word);
    };
    filterCss(css, {
      discardEmpty: false,
      // A `@keyframes` rule's name isn't a read of it.
      atRule: ({ name, params }) => {
        if (!KEYFRAMES.test(name)) scan(params);
      },
      decl: ({ value }) => {
        scan(value);
      },
    });
    let removed = 0;
    const result = filterCss(css, {
      atRule: ({ name, params }) => {
        if (!KEYFRAMES.test(name)) return undefined;
        const keyframes = unquote(params.trim());
        if (
          !defined.keyframes.has(keyframes) ||
          words.has(keyframes) ||
          external.hasWord(keyframes)
        ) {
          return undefined;
        }
        rules++;
        removed++;
        return false;
      },
      decl: ({ prop }) => {
        if (
          !prop.startsWith("--") ||
          !defined.properties.has(prop) ||
          read.has(prop) ||
          readOutside(prop)
        ) {
          return undefined;
        }
        declarations++;
        removed++;
        return false;
      },
    });
    css = result.css;
    if (removed === 0) break;
  }
  return { css, rules, declarations };
}

/**
 * The list inside a selector that is one `:is(…)` or `:where(…)` and
 * nothing else, as minifiers emit when they merge rules
 * (`:is(.a .b, .c .d)`); `undefined` for any other selector.
 */
export function wrappedList(text: string): string | undefined {
  const open = text.startsWith(":is(")
    ? 3
    : text.startsWith(":where(")
      ? 6
      : -1;
  if (open === -1 || !text.endsWith(")")) return undefined;
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "(") {
      depth++;
    } else if (char === ")" && --depth === 0) {
      return i === text.length - 1
        ? text.slice(open + 1, text.length - 1)
        : undefined;
    }
  }
  return undefined;
}

/** A pruner that drops what needs a class `removable` accepts. */
export function createStylePruner(
  removable: (cls: string) => boolean,
  /** Selectors kept whole whatever their classes (see `safelist`). */
  keep: (selector: string) => boolean = () => false,
): StylePruner {
  const verdicts = new Map<string, boolean>();
  const gone = (cls: string) => {
    let verdict = verdicts.get(cls);
    if (verdict === undefined) {
      verdict = removable(cls);
      verdicts.set(cls, verdict);
    }
    return verdict;
  };
  // An element matches a compound only with every class it requires, and
  // an `:is()` list wrapping a whole selector matches if any branch can.
  const canMatch = (selector: ParsedSelector): boolean => {
    if (keep(selector.text)) return true;
    const list = wrappedList(selector.text);
    if (list !== undefined) return parseSelectorList(list).some(canMatch);
    return selector.compounds.every(({ classes }) => !classes.some(gone));
  };
  return (css) => {
    let rules = 0;
    let selectors = 0;
    const result = filterCss(css, {
      rule: ({ selector, parsed }) => {
        if (!selector.includes(".")) return undefined;
        const kept = parsed.filter(canMatch);
        if (kept.length === parsed.length) return undefined;
        if (kept.length === 0) {
          rules++;
          return false;
        }
        selectors += parsed.length - kept.length;
        return kept.map(({ text }) => text).join(", ");
      },
    });
    return { css: result.css, rules, selectors, declarations: 0 };
  };
}

/**
 * A `safelist` entry: a class (`"x--grid"` or `".x--grid"`), which keeps
 * every selector it appears in, or a RegExp tested against each selector.
 */
export type SafelistEntry = string | RegExp;

/** Continues a class token: `.x--grid` isn't in `.x--grid-narrow`. */
function isClassChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 || // _
    code === 45 // -
  );
}

const NOT_CLASS_CHAR = /[^\w-]/g;

// Whether `selector` names a class of `names` (each escaped as CSS
// writes it) whole: from a `.`, a run of class characters and escapes
// that ends before one more class character.
function namesAnyClass(selector: string, names: ReadonlySet<string>): boolean {
  for (
    let dot = selector.indexOf(".");
    dot !== -1;
    dot = selector.indexOf(".", dot + 1)
  ) {
    let end = dot + 1;
    for (;;) {
      while (end < selector.length && isClassChar(selector.charCodeAt(end))) {
        end++;
      }
      if (names.has(selector.slice(dot + 1, end))) return true;
      // An escape (`\:`) continues the name.
      if (selector[end] !== "\\" || end + 1 >= selector.length) break;
      end += 2;
    }
  }
  return false;
}

// `safelist` as one test per selector. Its classes are looked up from
// each `.` in the selector instead of searched for one by one, since a
// page's safelist may list hundreds.
function safelistMatcher(
  safelist: readonly SafelistEntry[],
): ((selector: string) => boolean) | undefined {
  if (safelist.length === 0) return undefined;
  const names = new Set<string>();
  const patterns: RegExp[] = [];
  for (const entry of safelist) {
    if (typeof entry !== "string") patterns.push(entry);
    else {
      const cls = entry.startsWith(".") ? entry.slice(1) : entry;
      names.add(cls.replace(NOT_CLASS_CHAR, "\\$&"));
    }
  }
  return (selector) =>
    (names.size > 0 && namesAnyClass(selector, names)) ||
    patterns.some((pattern) => {
      // A `g` or `y` RegExp carries `lastIndex` from its last test.
      pattern.lastIndex = 0;
      return pattern.test(selector);
    });
}

/** Whether `selector` matches an entry of `safelist`. */
export function isSafelisted(
  selector: string,
  safelist: readonly SafelistEntry[],
): boolean {
  return safelistMatcher(safelist)?.(selector) ?? false;
}

/**
 * The pruner for `spec`'s stylesheets: a class goes when they define it,
 * `isPruned` says nothing renders it, and neither `content` nor `keep`
 * names it. A selector `safelist` matches stays whole.
 */
export function libraryStylePruner(input: {
  spec: LibrarySpec;
  projectRoot: string;
  isPruned: (cls: string) => boolean;
  /**
   * Whether a library module (`utils/x.js`, from `srcDir`) can load. Only
   * those may read or set a custom property or keyframes; by default, all.
   */
  loadable?: (key: string) => boolean;
  /** Files whose class names stay: the app's, as `content` reads them. */
  files: Iterable<{ code: string }>;
  safelist?: readonly SafelistEntry[] | undefined;
  /**
   * `false` trusts what an earlier call or analysis read of the
   * library's stylesheets and sources, as `analyzeFiles`' `recheck` does.
   * @default true
   */
  recheck?: boolean | undefined;
}): StylePruner | undefined {
  const { spec, projectRoot, isPruned } = input;
  const tokens = classTokensOf(spec);
  if (!spec.styles || !tokens) return undefined;
  if (input.recheck !== false) recheckLibraryFiles();
  const library = definedBy(spec.styles.stylesheets, projectRoot);
  const defined = library.classes;
  // Custom properties and keyframes the app's files or the library's own
  // sources name stay: a script may read or set them.
  const app: SourceReads = { words: new Set(), propertyPrefixes: [] };
  for (const { code } of input.files) readsIn(code, app);
  const loadable = input.loadable ?? (() => true);
  const external = externalReads(
    app,
    librarySourceReads(spec, projectRoot, loadable),
    loadable,
  );
  // What the app's files name stays, since the app may apply it: a class
  // it writes itself, or passes to a component, and every class starting
  // with a prefix it builds names from (`` `x--tag--${color}` ``).
  const named = new Set<string>(spec.styles.keep ?? []);
  const namedPrefixes: string[] = [];
  for (const { code } of input.files) {
    if (!code.includes(tokens.marker)) continue;
    for (const token of tokens.text(code)) {
      const cls = token.startsWith(".") ? token.slice(1) : token;
      if (isPrefixToken(cls)) namedPrefixes.push(cls);
      else named.add(cls);
    }
  }
  // Only a class the library's tokens can name may go: a class they never
  // read (one outside `classTokens`' namespace) is never known not
  // to render.
  const readable = (cls: string) =>
    cls.includes(tokens.marker) && tokens.text(cls).includes(`.${cls}`);
  const pruneRules = createStylePruner(
    (cls) =>
      defined.has(cls) &&
      !named.has(cls) &&
      !namedPrefixes.some((prefix) => cls.startsWith(prefix)) &&
      readable(cls) &&
      isPruned(`.${cls}`),
    safelistMatcher(input.safelist ?? []),
  );
  return (css) => {
    const pruned = pruneRules(css);
    const unread = pruneUnread(pruned.css, library, external);
    return {
      css: unread.css,
      rules: pruned.rules + unread.rules,
      selectors: pruned.selectors,
      declarations: unread.declarations,
    };
  };
}

const stylesheetsCache = new Map<
  string,
  { checked: number; parts: Defined[]; defined: Defined }
>();
const definedCache = new Map<
  string,
  { mtimeMs: number; checked: number; defined: Defined }
>();

// Each stylesheet is parsed only once per mtime, and statted once per
// `libraryCheck`, since a library's stylesheets run to megabytes and a
// build prunes every CSS file with them.
function definedBy(
  stylesheets: readonly string[],
  projectRoot: string,
): Defined {
  const key = `${projectRoot}\0${stylesheets.join("\0")}`;
  const check = libraryCheck();
  const cached = stylesheetsCache.get(key);
  if (cached?.checked === check) return cached.defined;
  const parts = stylesheetFiles(stylesheets, projectRoot).map((file) =>
    definedInFile(file, check),
  );
  if (
    cached?.parts.length === parts.length &&
    cached.parts.every((part, i) => part === parts[i])
  ) {
    cached.checked = check;
    return cached.defined;
  }
  const defined = newDefined();
  for (const part of parts) {
    for (const cls of part.classes) defined.classes.add(cls);
    for (const prop of part.properties) defined.properties.add(prop);
    for (const name of part.keyframes) defined.keyframes.add(name);
  }
  stylesheetsCache.set(key, { checked: check, parts, defined });
  return defined;
}

function definedInFile(file: string, check: number): Defined {
  const cached = definedCache.get(file);
  if (cached?.checked === check) return cached.defined;
  const { mtimeMs } = statSync(file);
  if (cached?.mtimeMs === mtimeMs) {
    cached.checked = check;
    return cached.defined;
  }
  const defined = newDefined();
  definedIn(readFileSync(file, "utf8"), defined);
  definedCache.set(file, { mtimeMs, checked: check, defined });
  return defined;
}

/** What a library's sources read, by module key (`utils/x.js`). */
type LibraryReads = {
  // The modules read so far, not every one `srcDir` holds.
  keys: string[];
  /** Each word's modules, as indexes into `keys`. */
  wordModules: Map<string, number[]>;
  prefixes: Array<{ prefix: string; module: number }>;
};

type SourceFile = { mtimeMs: number; reads: SourceReads };

const SOURCE = /\.(?:svelte|[cm]?[jt]s)$/;

const sourceReadsCache = new Map<
  string,
  {
    checked: number;
    src: string;
    // The sources no call has statted in the `checked` check.
    unchecked: string[];
    files: Map<string, SourceFile>;
    reads: LibraryReads;
  }
>();

// Only the files `loadable` accepts are read: a one-page build loads a
// tenth of a library's sources. The directory is listed once per
// `libraryCheck`, each file statted once per check and read once per
// mtime, so a later call reads only what its `loadable` adds. Indexed
// by word, so a pruner never merges the words of every module that
// can load.
function librarySourceReads(
  spec: LibrarySpec,
  projectRoot: string,
  loadable: (key: string) => boolean,
): LibraryReads {
  const cacheKey = `${spec.name}\0${spec.srcDir}\0${projectRoot}`;
  const check = libraryCheck();
  let library = sourceReadsCache.get(cacheKey);
  let stale = false;
  if (library?.checked !== check) {
    const src = path.join(
      requirePackageDir(spec.name, projectRoot),
      spec.srcDir,
    );
    const unchecked = listSources(src);
    if (library) {
      const listed = new Set(unchecked);
      for (const key of library.files.keys()) {
        if (listed.has(key)) continue;
        library.files.delete(key);
        stale = true;
      }
      library.checked = check;
      library.src = src;
      library.unchecked = unchecked;
    } else {
      library = {
        checked: check,
        src,
        unchecked,
        files: new Map(),
        reads: indexed([]),
      };
      sourceReadsCache.set(cacheKey, library);
    }
  }
  const { files, reads } = library;
  const unchecked: string[] = [];
  for (const key of library.unchecked) {
    if (!loadable(key)) {
      unchecked.push(key);
      continue;
    }
    const file = path.join(library.src, key);
    const { mtimeMs } = statSync(file);
    const known = files.get(key);
    if (known?.mtimeMs === mtimeMs) continue;
    const own: SourceReads = { words: new Set(), propertyPrefixes: [] };
    readsIn(readFileSync(file, "utf8"), own);
    files.set(key, { mtimeMs, reads: own });
    // An edited file's old words are in the index; only a new one appends.
    if (known) stale = true;
    else if (!stale) addReads(reads, key, own);
  }
  library.unchecked = unchecked;
  if (stale) library.reads = indexed([...files]);
  return library.reads;
}

// Lists with file types, so a directory named like a source (`x.js`) is
// never read. A symlink counts when it leads to a file.
function listSources(src: string): string[] {
  const keys: string[] = [];
  for (const entry of readdirSync(src, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!SOURCE.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const key = path.relative(src, file);
    if (key.includes("node_modules")) continue;
    if (
      !entry.isFile() &&
      !(entry.isSymbolicLink() && statSync(file).isFile())
    ) {
      continue;
    }
    keys.push(key.split(path.sep).join("/"));
  }
  return keys;
}

function indexed(files: ReadonlyArray<[string, SourceFile]>): LibraryReads {
  const reads: LibraryReads = {
    keys: [],
    wordModules: new Map(),
    prefixes: [],
  };
  for (const [key, file] of files) addReads(reads, key, file.reads);
  return reads;
}

// Appends in place: a pruner made earlier sees the module too, but its
// `loadable` already rejected it, or that call would have read it.
function addReads(reads: LibraryReads, key: string, own: SourceReads): void {
  const module = reads.keys.push(key) - 1;
  for (const word of own.words) {
    const modules = reads.wordModules.get(word);
    if (modules) modules.push(module);
    else reads.wordModules.set(word, [module]);
  }
  for (const prefix of own.propertyPrefixes) {
    reads.prefixes.push({ prefix, module });
  }
}

// Only the library modules `loadable` accepts count, since only
// those run.
function externalReads(
  app: SourceReads,
  library: LibraryReads,
  loadable: (key: string) => boolean,
): ExternalReads {
  // Memoized, since `loadable` would otherwise run once per word.
  const loads = new Map<number, boolean>();
  const moduleLoads = (module: number) => {
    let can = loads.get(module);
    if (can === undefined) {
      can = loadable(library.keys[module] ?? "");
      loads.set(module, can);
    }
    return can;
  };
  return {
    hasWord: (word) =>
      app.words.has(word) ||
      (library.wordModules.get(word)?.some(moduleLoads) ?? false),
    propertyPrefixes: [
      ...app.propertyPrefixes,
      ...library.prefixes.flatMap(({ prefix, module }) =>
        moduleLoads(module) ? [prefix] : [],
      ),
    ],
  };
}
