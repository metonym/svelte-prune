import { realpathSync } from "node:fs";

export const RE_EXT_SVELTE: RegExp = /\.svelte$/;

export const RE_EXT_JS: RegExp = /\.js$/;

const RE_MODULE_QUERY = /[?#].*$/;

/** `.css` and the preprocessor files a bundler compiles to CSS. */
export const RE_EXT_STYLESHEET: RegExp =
  /\.(css|scss|sass|less|styl|stylus|pcss|postcss)$/;

export function isSvelteFile(id: string): id is `${string}.svelte` {
  return RE_EXT_SVELTE.test(id);
}

/** `App.svelte?svelte&type=style&lang.css` -> `App.svelte`. */
export function stripQuery(id: string): string {
  return id.replace(RE_MODULE_QUERY, "");
}

export function realpath(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The error class lives here, beside errorMessage, since every entry loads
// this module already: a module of its own would add one to each start.

/**
 * Which failure it is, stable across releases: a code is never reused for
 * another meaning.
 */
export type SveltePruneErrorCode =
  /** A package the spec or `styles.stylesheets` names isn't installed. */
  | "SP_PACKAGE_NOT_FOUND"
  /** `styles.stylesheets` names a package, not a file in it. */
  | "SP_STYLESHEET_NOT_IN_PACKAGE"
  /** `styles.stylesheets` names a file, or a glob, that matches no file. */
  | "SP_STYLESHEET_NOT_FOUND"
  /** A render of the library's components the analysis can't follow. */
  | "SP_UNSUPPORTED_COMPONENT";

/** An error svelte-prune names: its `code` says which failure. */
export class SveltePruneError extends Error {
  readonly code: SveltePruneErrorCode;
  constructor(
    code: SveltePruneErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
  }
}

/**
 * The key a bundler-resolved import is recorded under:
 * `import … from source` in file `from`.
 */
export function importKey(from: string, source: string): string {
  return `${from}\0${source}`;
}
