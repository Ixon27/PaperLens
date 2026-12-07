/** Last page seen in this window, shared by the lightweight preview and the full PDF reader. */
const pages = new Map<string, number>();

export function readingPage(id: string): number {
  return pages.get(id) ?? 1;
}

export function rememberReadingPage(id: string, page: number) {
  if (page > 1) pages.set(id, page);
  else pages.delete(id);
}
