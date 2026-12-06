// A map with at most `limit` calls in flight: a fixed set of loops pull
// from one shared cursor, so results keep the order of `items` and a long
// list never opens every file, socket or page at once. The first failure
// rejects the whole call and stops the loops from starting another item;
// calls already in flight still finish. The limit comes from the
// resource, not the core count. A package that needs it carries an
// identical copy, and it runs on Node as on Bun.
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!(limit >= 1)) throw new RangeError(`limit is ${limit}, not 1 or more`);
  const results = new Array<R>(items.length);
  // One iterator for every loop: each `for` takes the next item from it.
  // Over a copy, since a caller may change `items` (a page that closes
  // leaves its list) while the calls run.
  const cursor = items.slice().entries();
  let failed = false;
  const loop = async (): Promise<void> => {
    for (const [index, item] of cursor) {
      try {
        results[index] = await run(item, index);
      } catch (error) {
        failed = true;
        throw error;
      }
      if (failed) return;
    }
  };
  const loops = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: loops }, loop));
  return results;
}
