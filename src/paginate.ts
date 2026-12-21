// Chaingraph instances clamp how many rows a select returns and drop the rest silently, so an
// unbounded query truncates without saying so. Page size must stay at or below that clamp,
// otherwise a clamped page looks like the final short page and paging stops early.
export const CHAINGRAPH_PAGE_SIZE = 1000;

const KNOWN_ROW_CAPS = new Set([1000, 5000, 10000]);

function assertValidPageSize(pageSize: number) {
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new RangeError(`pageSize must be a positive integer, got ${pageSize}`);
  }
}

function warnOnSuspiciousPageSize(pageLength: number, pageSize: number) {
  if (pageLength > pageSize) {
    console.warn(
      `chaingraph-ts: page returned ${pageLength} rows for limit ${pageSize}`
    );
  } else if (pageLength < pageSize && KNOWN_ROW_CAPS.has(pageLength)) {
    console.warn(
      `chaingraph-ts: short page returned exactly ${pageLength} rows (a common Chaingraph row cap) ` +
      `for pageSize ${pageSize}; results may be truncated. Pass a smaller pageSize.`
    );
  }
}

// Offset paging needs the query to order deterministically; rows are deduplicated by key in
// case new rows land between pages.
export async function paginate<Row>(
  fetchPage: (limit: number, offset: number) => Promise<Row[]>,
  rowKey: (row: Row) => string,
  pageSize = CHAINGRAPH_PAGE_SIZE
) {
  assertValidPageSize(pageSize);
  const rows: Row[] = [];
  const seenKeys = new Set<string>();

  for (let offset = 0; ; offset += pageSize) {
    const page = await fetchPage(pageSize, offset);
    warnOnSuspiciousPageSize(page.length, pageSize);

    let added = 0;
    for (const row of page) {
      const key = rowKey(row);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      rows.push(row);
      added++;
    }
    if (page.length < pageSize) break;
    if (added === 0) {
      console.warn(
        `chaingraph-ts: paginate stopped after a full page at offset ${offset} produced no new rows`
      );
      break;
    }
  }

  return rows;
}

// Keyset paging avoids skipping rows when earlier items are removed (e.g. UTXOs spent mid-scan)
// and avoids Postgres OFFSET scanning costs.
export async function paginateKeyset<Row, Cursor>(
  initialCursor: Cursor,
  fetchPage: (limit: number, cursor: Cursor) => Promise<Row[]>,
  nextCursor: (lastRow: Row) => Cursor,
  rowKey: (row: Row) => string,
  pageSize = CHAINGRAPH_PAGE_SIZE
) {
  assertValidPageSize(pageSize);
  const rows: Row[] = [];
  const seenKeys = new Set<string>();
  let cursor = initialCursor;

  while (true) {
    const page = await fetchPage(pageSize, cursor);
    warnOnSuspiciousPageSize(page.length, pageSize);

    let added = 0;
    for (const row of page) {
      const key = rowKey(row);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      rows.push(row);
      added++;
    }
    if (page.length < pageSize) break;
    if (added === 0) {
      console.warn('chaingraph-ts: paginateKeyset stopped after a full page produced no new rows');
      break;
    }
    cursor = nextCursor(page[page.length - 1]);
  }

  return rows;
}
