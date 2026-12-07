export interface SearchExcerpt {
  source: 'title' | 'authors' | 'body' | 'highlight' | 'note';
  snippet: string;
  ranges: { start: number; end: number }[];
}

export interface PaperSearchMatch extends SearchExcerpt {
  related?: SearchExcerpt[];
  location?: 'dispersed' | 'unverified';
  highlightId: string | null;
  page: number | null;
  blockIdx?: number;
  quote?: string;
}
