import { statSync } from "node:fs";
import path from "node:path";

import {
  createExportResolver,
  type Export,
  type ExportResolver,
} from "./exports";
import { libraryCheck } from "./file-checks";
import { LibraryPaths, libraryPaths, type LibrarySpec } from "./library-paths";
import { installedMajor, requirePackageDir } from "./package";
import { readPackageExports } from "./package-exports";

export class Library extends LibraryPaths {
  readonly root: string;
  /**
   * Export name -> module key in `srcDir` (`Button`
   * -> `Button/Button.svelte`).
   */
  readonly components: ReadonlyMap<string, string>;

  constructor(
    spec: LibrarySpec,
    root: string,
    components: ReadonlyMap<string, string>,
  ) {
    super(spec);
    this.root = root;
    this.components = components;
  }

  get src(): string {
    return path.join(this.root, this.spec.srcDir);
  }

  private exports?: ExportResolver;

  exportOf(name: string): Export {
    this.exports ??= createExportResolver(this.src);
    return this.exports.exportOf(this.spec.barrel, name);
  }

  private svelte?: { major: number | undefined };

  /**
   * Resolved from the library's root: it decides whether content is passed
   * as `children` (Svelte 5).
   */
  get svelteMajor(): number | undefined {
    this.svelte ??= { major: installedMajor("svelte", this.root) };
    return this.svelte.major;
  }
}

const libraryCache = new Map<
  string,
  {
    mtimeMs: number;
    checked: number;
    components: ReadonlyMap<string, string>;
    library: Library;
  }
>();

/**
 * Cached by the barrel's mtime, checked once per `libraryCheck`, so a
 * linked checkout edited between watch rebuilds is reread. The same
 * `Library` until then, so what it resolves lazily (its exports,
 * Svelte's version) is read once too.
 */
export function libraryAt(spec: LibrarySpec, root: string): Library {
  const cacheKey = `${spec.name}\0${root}`;
  const cached = libraryCache.get(cacheKey);
  const check = libraryCheck();
  if (cached?.checked !== check) {
    const { mtimeMs } = statSync(path.join(root, spec.srcDir, spec.barrel));
    if (cached?.mtimeMs === mtimeMs) {
      cached.checked = check;
    } else {
      const components = new Map<string, string>();
      const prefix = libraryPaths(spec).srcPrefix;
      for (const [name, target] of readPackageExports(root, spec)) {
        if (target.name === "default" && target.path.endsWith(".svelte")) {
          components.set(name, target.path.slice(prefix.length));
        }
      }
      const library = new Library(spec, root, components);
      libraryCache.set(cacheKey, {
        mtimeMs,
        checked: check,
        components,
        library,
      });
      return library;
    }
  }
  if (cached.library.spec !== spec) {
    cached.library = new Library(spec, root, cached.components);
  }
  return cached.library;
}

const packageRoots = new Map<string, { checked: number; root: string }>();

// The package is resolved from `projectRoot` only once per
// `libraryCheck`, since an install can move between builds.
export function loadLibrary(spec: LibrarySpec, projectRoot: string): Library {
  const key = `${spec.name}\0${projectRoot}`;
  const check = libraryCheck();
  let cached = packageRoots.get(key);
  if (cached?.checked !== check) {
    cached = {
      checked: check,
      root: requirePackageDir(spec.name, projectRoot),
    };
    packageRoots.set(key, cached);
  }
  return libraryAt(spec, cached.root);
}
