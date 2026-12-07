import { createHash } from 'node:crypto';
import { ANALYSIS_PARTS, type AnalysisPartId, type AnalysisStatusDto } from '../../shared/analysis';
import { analysisPartModels, claimAnalysisDraft, commitAnalysis, latestAnalysisJob, readAnalysisDraft, saveAnalysisPart, type AnalysisParts } from '../analysis-persistence';
import { getArtifact, getPaper, madeByOf } from '../db';
import { HttpError } from '../http-error';
import { activeJob, startJob } from '../jobs';
import { resolveModel, runLlm } from '../llm/index';
import { paperSystem } from '../pdf/context';
import { fill, loadPrompt } from '../prompts';
import { getSettings } from '../settings';
import { resolveField } from '../../shared/fields';
import { fieldPrompt } from '../fields';

export const RETRY_SUFFIX = '\n\n(다시. 설명하지 말고 위 #### 소제목을 글자 그대로 쓴 본문만 출력하라.)';
const TEXT_THROTTLE_MS = 200;

/** Reading order of the analysis; a section belongs to the first entry its `####` title starts with. */
export const SECTION_ORDER = ['요약', 'Why', 'Abstract', 'Introduction', 'Methods', 'Results', '본문', 'Discussion', '한계점', '핵심 개념 심층', '연구 적용'];

/** Sections earlier prompts wrote and the analysis no longer shows (definitions live in the 키워드 사전). */
const RETIRED = ['읽기 로드맵', '공부 단어장'];
/** Earlier section names → current ones, so analyses made before a rename read like new ones. */
const RENAMED: Record<string, string> = {
  '한 줄 메시지': '요약',
  '무엇을 왜 했나': 'Why',
  '연구 배경과 질문': 'Why',
  '내 연구에 쓸 지점': '연구 적용',
};
const RETIRED_SUBHEADING = /^#{5,6}\s+공부 단어장\s*$/;

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^####\s+(.+)$/;

interface Section {
  title: string | null;
  lines: string[];
}

/** `Methods — 따라 하면…` → `Methods`, `Abstract 뜯어보기` → `Abstract`, `한 줄 메시지` → `요약`. */
export function sectionTitle(raw: string): string {
  const title = raw.replace(/\s+[—–-]\s+.*$/, '').replace(/\s+뜯어보기$/, '').trim();
  return RENAMED[title] ?? title;
}

/** `####` sections of one call's output; text before the first heading stays with the first section. */
function sectionsOf(part: string): Section[] {
  const sections: Section[] = [];
  const preamble: string[] = [];
  let fence = false;
  for (const line of part.split('\n')) {
    if (FENCE.test(line)) fence = !fence;
    const m = fence ? null : HEADING.exec(line);
    if (m) {
      const title = sectionTitle(m[1]);
      sections.push({ title, lines: [`#### ${title}`] });
    } else if (fence || !RETIRED_SUBHEADING.test(line)) (sections.at(-1)?.lines ?? preamble).push(line);
  }
  const lead = preamble.join('\n').trim();
  if (!sections.length) return lead ? [{ title: null, lines: [lead] }] : [];
  if (lead) sections[0].lines.unshift(lead, '');
  return sections;
}

/**
 * Merge the calls' outputs in SECTION_ORDER (unknown sections follow in their original order), under
 * the current section names and without retired sections. Also applied to stored analyses on read.
 */
export function orderSections(parts: string[]): string {
  const rank = (title: string | null) => {
    const i = title === null ? -1 : SECTION_ORDER.findIndex((name) => title.startsWith(name));
    return i === -1 ? SECTION_ORDER.length : i;
  };
  return parts
    .flatMap(sectionsOf)
    .filter((s) => s.title === null || !RETIRED.some((name) => s.title!.startsWith(name)))
    .map((s, i) => ({ text: s.lines.join('\n').trim(), key: rank(s.title), i }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((s) => s.text)
    .join('\n\n');
}

export function getAnalysisStatus(paperId: string): AnalysisStatusDto {
  const saved = getArtifact(paperId, 'analysis');
  const draft = readAnalysisDraft(paperId);
  const job = activeJob(paperId, 'analysis') ?? latestAnalysisJob(paperId);
  return {
    saved: saved ? {
      content: orderSections([saved.content]), meta: JSON.parse(saved.meta), by: madeByOf(saved), updatedAt: saved.updated_at,
    } : null,
    draft: draft ? {
      content: orderSections(ANALYSIS_PARTS.flatMap((id) => draft.parts[id]?.text ?? [])),
      field: draft.input.field, requested: draft.input.requested,
      callsDone: Object.keys(draft.parts).length, partModels: analysisPartModels(draft.parts),
    } : null,
    job: job ? { id: job.id, kind: 'analysis', status: job.status, progress: job.progress, message: job.message, error: job.error } : null,
  };
}

function hasSection(text: string): boolean {
  let fenced = false;
  let section = false;
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    const heading = !fenced && HEADING.exec(line);
    if (heading) {
      const title = sectionTitle(heading[1]);
      section = title.length > 0 && !RETIRED.some((name) => title.startsWith(name));
    } else if (section && line.trim() && !RETIRED_SUBHEADING.test(line)) {
      return true;
    }
  }
  return false;
}

/** Never replace the saved artifact until every identified part of this draft is complete. */
export function startAnalysis(paperId: string, expectedJobId: string | null, restart = false): string {
  const active = activeJob(paperId, 'analysis');
  if (active) return active.id;
  if ((latestAnalysisJob(paperId)?.id ?? null) !== expectedJobId) {
    throw new HttpError(409, '분석 상태가 바뀌었습니다. 다시 불러와 주세요.');
  }
  const paper = getPaper(paperId);
  if (!paper) throw new HttpError(404, '논문을 찾을 수 없습니다');
  const draft = restart ? null : readAnalysisDraft(paperId);
  const field = draft?.input.field ?? resolveField(paper.field, paper.field_suggested);
  const system = paperSystem({ ...paper, field });
  const source = createHash('sha256').update(system).digest('hex');
  if (draft && draft.input.source !== source) {
    throw new HttpError(409, '논문 원문이 바뀌어 이전 초안을 이어 쓸 수 없습니다. 새로 분석해 주세요.');
  }
  const input = draft?.input ?? (() => {
    const settings = getSettings();
    return { field, source, requested: resolveModel('heavy', settings), readerContext: settings.readerContext };
  })();
  const { requested, readerContext } = input;
  const parts: AnalysisParts = draft?.parts ?? {};
  const missing = ANALYSIS_PARTS.filter((id) => !parts[id]);

  return startJob(paperId, 'analysis', async (ctx) => {
    claimAnalysisDraft(paperId, ctx.jobId, input, draft?.jobId ?? null);

    // Calls stream concurrently. Previous successful parts seed the live text but are not run again.
    const text = ANALYSIS_PARTS.map((id) => parts[id]?.text ?? '');
    let done = ANALYSIS_PARTS.length - missing.length;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const showText = () => {
      timer = undefined;
      ctx.setText(text.filter(Boolean).join('\n\n'));
    };
    const scheduleText = () => {
      timer ??= setTimeout(showText, TEXT_THROTTLE_MS);
    };

    const P = loadPrompt('analysis');
    const head = fill(P.COMMON, { title: paper.title, context: readerContext });
    const runCall = async (id: AnalysisPartId) => {
      const prompt = head + '\n\n---\n\n' + fill(P['CALL ' + id], {
        methods: fieldPrompt(field, 'METHODS'),
        results: P['RESULTS:default'],
        review_methods: P['METHODS:review'],
        review_results: P['RESULTS:review'],
      });
      const call = (prompt: string) => {
        text[id - 1] = '';
        return runLlm({
          system, prompt, profile: 'heavy', model: requested, signal: ctx.signal,
          onDelta: (delta) => {
            if (ctx.signal.aborted) return;
            text[id - 1] += delta;
            scheduleText();
          },
        });
      };
      let result = await call(prompt);
      ctx.signal.throwIfAborted();
      if (!hasSection(result.text)) {
        result = await call(prompt + RETRY_SUFFIX);
        ctx.signal.throwIfAborted();
        if (!hasSection(result.text)) throw new Error(`분석 ${id}번 부분의 응답 형식이 올바르지 않습니다.`);
      }
      const part = { text: result.text.trim(), by: result.by };
      saveAnalysisPart(paperId, ctx.jobId, id, part);
      parts[id] = part;
      text[id - 1] = part.text;
      scheduleText();
      ctx.progress(++done / ANALYSIS_PARTS.length, `분석 ${done}/${ANALYSIS_PARTS.length} 완료`);
    };

    showText();
    ctx.progress(done / ANALYSIS_PARTS.length, missing.length ? `남은 ${missing.length}부분 작성 중…` : '분석 저장 중…');
    const settled = await Promise.allSettled(missing.map(runCall));
    clearTimeout(timer);
    const content = orderSections(ANALYSIS_PARTS.flatMap((id) => parts[id]?.text ?? []));
    ctx.setText(content);
    ctx.signal.throwIfAborted();
    const failure = settled.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason;
    commitAnalysis(paperId, ctx.jobId, content, field, parts);
  });
}
