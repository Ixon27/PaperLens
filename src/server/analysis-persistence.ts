import { ANALYSIS_PARTS, type AnalysisPartId, type AnalysisPartModels, type AnalysisSaveStatus } from '../shared/analysis';
import type { FieldId } from '../shared/fields';
import type { ModelSpec } from '../shared/models';
import { db, putArtifact, tx } from './db';
import type { JobRow } from './jobs';

interface AnalysisInput {
  field: FieldId;
  requested: ModelSpec;
  readerContext: string;
  source: string;
}

interface AnalysisPart {
  text: string;
  by: ModelSpec;
}

export type AnalysisParts = Partial<Record<AnalysisPartId, AnalysisPart>>;

interface DraftRow {
  job_id: string;
  input: string;
  part_1: string | null;
  part_2: string | null;
  part_3: string | null;
}

// A local work-in-progress is separate from the artifact exported and synced as the saved analysis.
db.exec(`CREATE TABLE IF NOT EXISTS analysis_drafts (
  paper_id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL, input TEXT NOT NULL,
  part_1 TEXT, part_2 TEXT, part_3 TEXT
)`);

export function latestAnalysisJob(paperId: string): JobRow | null {
  const row = db.prepare("SELECT * FROM jobs WHERE paper_id=? AND kind='analysis' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(paperId);
  return (row as JobRow | undefined) ?? null;
}

export function analysisSaveStatus(paperId: string): AnalysisSaveStatus {
  const saved = db.prepare("SELECT meta FROM artifacts WHERE paper_id=? AND kind='analysis'").get(paperId) as { meta: string } | undefined;
  if (saved) {
    const callsDone: unknown = JSON.parse(saved.meta)?.callsDone;
    return typeof callsDone === 'number' && callsDone < ANALYSIS_PARTS.length ? 'partial' : 'complete';
  }
  const partial = db.prepare('SELECT 1 FROM analysis_drafts WHERE paper_id=? AND COALESCE(part_1,part_2,part_3) IS NOT NULL').get(paperId);
  return partial ? 'partial' : 'none';
}

export function readAnalysisDraft(paperId: string) {
  const row = db.prepare('SELECT * FROM analysis_drafts WHERE paper_id=?').get(paperId) as DraftRow | undefined;
  if (!row) return null;
  const parts: AnalysisParts = {};
  for (const id of ANALYSIS_PARTS) {
    const part = row[`part_${id}`];
    if (part) parts[id] = JSON.parse(part) as AnalysisPart;
  }
  return { jobId: row.job_id, input: JSON.parse(row.input) as AnalysisInput, parts };
}

export function claimAnalysisDraft(paperId: string, jobId: string, input: AnalysisInput, previousJobId: string | null) {
  if (previousJobId !== null) {
    const claimed = db.prepare('UPDATE analysis_drafts SET job_id=? WHERE paper_id=? AND job_id=?').run(jobId, paperId, previousJobId);
    if (!claimed.changes) throw new Error('분석 초안이 바뀌었습니다. 다시 불러와 주세요.');
    return;
  }
  db.prepare(`INSERT INTO analysis_drafts(paper_id,job_id,input) VALUES(?,?,?)
    ON CONFLICT(paper_id) DO UPDATE SET job_id=excluded.job_id,input=excluded.input,part_1=NULL,part_2=NULL,part_3=NULL`)
    .run(paperId, jobId, JSON.stringify(input));
}

export function saveAnalysisPart(paperId: string, jobId: string, id: AnalysisPartId, part: AnalysisPart) {
  const saved = db.prepare(`UPDATE analysis_drafts SET part_${id}=? WHERE paper_id=? AND job_id=?`)
    .run(JSON.stringify(part), paperId, jobId);
  if (!saved.changes) throw new Error('분석 초안이 바뀌었습니다. 다시 불러와 주세요.');
}

export function analysisPartModels(parts: AnalysisParts): AnalysisPartModels {
  const models: AnalysisPartModels = {};
  for (const id of ANALYSIS_PARTS) {
    const part = parts[id];
    if (part) models[id] = part.by;
  }
  return models;
}

export function commitAnalysis(paperId: string, jobId: string, content: string, field: FieldId, parts: AnalysisParts) {
  const model = parts[1]?.by;
  const by = model && ANALYSIS_PARTS.every((id) => {
    const part = parts[id]?.by;
    return part?.engine === model.engine && part.model === model.model && part.effort === model.effort;
  }) ? model : null;
  tx(() => {
    const removed = db.prepare('DELETE FROM analysis_drafts WHERE paper_id=? AND job_id=? AND part_1 IS NOT NULL AND part_2 IS NOT NULL AND part_3 IS NOT NULL')
      .run(paperId, jobId);
    if (!removed.changes) throw new Error('분석 초안이 바뀌었습니다. 다시 불러와 주세요.');
    putArtifact(paperId, 'analysis', content, { field, callsDone: ANALYSIS_PARTS.length, partModels: analysisPartModels(parts), by }, by);
  });
}
