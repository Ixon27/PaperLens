import { FIELDS, FIELD_LABELS, FIELD_SCOPES, isFieldId } from '../../shared/fields';
import type { FieldSuggestion } from '../../shared/field-suggestion';
import { db, type PaperRow } from '../db';
import { parseJsonLoose } from '../json';
import { classifyEngineFailure } from '../llm/engine-failure';
import { enginesAvailable, runLlm } from '../llm/index';
import { abstractOrPageOne } from '../pdf/context';
import { fill, loadPrompt } from '../prompts';
import { getSettings, type Engine } from '../settings';

/** Run only the engine named by this request; an alternate is an offer, never a retry. */
export async function suggestField(paper: PaperRow, engine: Engine): Promise<FieldSuggestion> {
  const installed = enginesAvailable();
  const other = engine === 'claude' ? 'codex' : 'claude';
  const alternate = installed[other] ? other : null;
  if (!installed[engine]) return { status: 'unavailable', reason: 'missing', alternate };

  const { quickModel: model, quickEffort: effort } = getSettings()[engine];
  const fields = FIELDS.map((f) => `- ${f}: ${FIELD_LABELS[f]} — ${FIELD_SCOPES[f]}`).join('\n');
  const prompt = fill(loadPrompt('field').PROMPT, { title: paper.title, abstract: abstractOrPageOne(paper), fields });
  let text: string;
  try {
    ({ text } = await runLlm({
      system: '너는 연구 논문의 학문 분야를 분류한다. JSON 하나로만 답한다.',
      prompt,
      profile: 'quick',
      model: { engine, model, effort },
    }));
  } catch (e) {
    const reason = classifyEngineFailure(e instanceof Error ? e.message : String(e));
    if (!reason) throw e;
    return { status: 'unavailable', reason, alternate };
  }
  let parsed: { field?: unknown } | null;
  try {
    parsed = parseJsonLoose<{ field?: unknown } | null>(text);
  } catch {
    return { status: 'unrecognized' };
  }
  if (!isFieldId(parsed?.field)) return { status: 'unrecognized' };
  db.prepare('UPDATE papers SET field_suggested=? WHERE id=?').run(parsed.field, paper.id);
  return { status: 'suggested', suggested: parsed.field, engine };
}
