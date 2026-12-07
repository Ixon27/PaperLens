import type { FieldId } from './fields';
import type { MadeBy, ModelSpec } from './models';

export const ANALYSIS_PARTS = [1, 2, 3] as const;
export type AnalysisPartId = (typeof ANALYSIS_PARTS)[number];
export type AnalysisPartModels = Partial<Record<AnalysisPartId, MadeBy>>;
export type AnalysisSaveStatus = 'none' | 'partial' | 'complete';

export interface AnalysisStatusDto {
  saved: { content: string; meta: Record<string, unknown>; by: MadeBy | null; updatedAt: string } | null;
  draft: { content: string; field: FieldId; requested: ModelSpec; callsDone: number; partModels: AnalysisPartModels } | null;
  job: {
    id: string;
    kind: 'analysis';
    status: 'queued' | 'running' | 'done' | 'error';
    progress: number;
    message: string | null;
    error: string | null;
  } | null;
}
