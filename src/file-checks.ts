// The library's files are checked for changes (statted, or their
// package's version read) once per check, not once per read. Each
// analysis starts one, unless its caller knows the install hasn't
// changed since the last (`recheck: false`), so skipping a check only
// trusts what an earlier one read.
let checkCount = 0;

// Starts a check, so every library cache reads its files' state again.
export function recheckLibraryFiles(): void {
  checkCount++;
}

// A cache entry records the check it was read in, so it's read again
// only once a new one starts.
export function libraryCheck(): number {
  return checkCount;
}
