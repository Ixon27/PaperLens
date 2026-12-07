export interface SyncConflictSummary {
  id: number;
  paperId: string | null;
  paperTitle: string | null;
  entity: string;
  key: string;
  itemName: string | null;
  at: string;
  hasContent: boolean;
}

export interface SyncConflictPage {
  items: SyncConflictSummary[];
  nextBefore: number | null;
}

export interface SyncConflictContent {
  /** A slice of the original serialized record, or null for conflicts without a prior value. */
  text: string | null;
  /** Offset in Unicode code points, not UTF-16 code units. */
  nextOffset: number | null;
}
