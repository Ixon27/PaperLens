import { comparisonSourceHref, type ComparisonDimension, type ComparisonSource } from '../../shared/comparison';

const RETURN_PARAM = 'comparisonReturn';
const BASE = 'https://paperlens.invalid';

function libraryUrl(href: string): URL | null {
  if (href !== '/' && !href.startsWith('/?')) return null;
  const url = new URL(href, BASE);
  return url.pathname === '/' && !url.hash ? url : null;
}

export function comparisonClaimAnchor(dimension: ComparisonDimension, cell: number | 'synthesis', sourceIndex: number): string {
  return `comparison-${dimension}-${cell === 'synthesis' ? cell : `paper-${cell}`}-source-${sourceIndex}`;
}

export function comparisonEvidenceHrefs(source: ComparisonSource, comparisonId: string, anchor: string, libraryHref = '/'): { evidenceHref: string; returnHref: string } {
  const library = libraryUrl(libraryHref) ?? new URL('/', BASE);
  library.searchParams.set('comparison', comparisonId);
  library.searchParams.set('claim', anchor);
  const returnHref = `${library.pathname}${library.search}`;
  const evidence = new URL(comparisonSourceHref(source), BASE);
  evidence.searchParams.set('view', 'read');
  evidence.searchParams.set('sourceBlock', String(source.blockIdx));
  evidence.searchParams.set(RETURN_PARAM, returnHref);
  return { evidenceHref: `${evidence.pathname}${evidence.search}${evidence.hash}`, returnHref };
}

export function comparisonReturnHref(search: string): string | null {
  const href = new URLSearchParams(search).get(RETURN_PARAM);
  const url = href === null ? null : libraryUrl(href);
  return url?.searchParams.get('comparison') && url.searchParams.get('claim') ? href : null;
}
