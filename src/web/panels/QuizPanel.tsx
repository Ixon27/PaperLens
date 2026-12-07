import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { QUIZ_BATCH_SIZE, type QuizBatch, type QuizResponse, type QuizSource } from '../../shared/quiz';
import { api } from '../api';
import { AiUsageNotice } from '../components/AiUsageNotice';
import { inputCls, primaryBtnCls, smallBtnCls } from '../components/Dialog';
import { isCancelled, JobBar } from '../components/JobBar';
import { Markdown } from '../components/Markdown';
import { ModelBadge } from '../components/ModelBadge';
import { usePaper } from '../state/paper';
import { useJob } from '../state/useJob';
import { useViewer } from '../state/viewer';
import { JobLookupFeedback, ResultLoadFeedback } from './ResultFeedback';
import { useResultData } from './useResultData';

export function QuizPanel() {
  const { paper, blocks } = usePaper();
  const { panelVisible, tab, resultFocus, takeResultFocus } = useViewer();
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [showOptions, setShowOptions] = useState(false);
  const batchWarning = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const failure = useRef<HTMLParagraphElement>(null);
  const failedReadFocus = useRef<number | null>(null);
  const noticeRead = useRef<{ requested: number | null; started: number | null }>({ requested: null, started: null });
  noticeRead.current.requested = resultFocus?.tool === 'quiz' && resultFocus.status === 'done' ? resultFocus.nonce : null;
  const read = useCallback((signal: AbortSignal) => {
    noticeRead.current.started = noticeRead.current.requested;
    return api<QuizResponse>(`/api/papers/${paper.id}/quiz`, { signal });
  }, [paper.id]);
  const { data, loading, error, reload } = useResultData(read);
  useEffect(() => {
    setGenerationError(null);
    setBatchId(null);
    setShowOptions(false);
  }, [paper.id]);
  const job = useJob('quiz', { onFinish: (j) => { if (j.status === 'done') { setGenerationError(null); reload(); } } });
  const batches = data?.quiz?.batches ?? [];
  const latest = batches.at(-1);
  const selected = batches.find((b) => b.id === batchId) ?? latest;
  // Keep the current questions and local choices visible while adding another batch.
  useEffect(() => { if (selected && batchId === null) setBatchId(selected.id); }, [selected, batchId]);
  const hasText = blocks?.some((b) => !b.isRef && b.text.replace(/\s/g, '').length >= 12) ?? false;
  const canGenerate = data !== undefined && !loading && error === null && job.loaded && hasText && !starting && !job.running;
  const failureMessage = generationError ?? (job.job?.status === 'error' && !isCancelled(job.job) ? job.job.error ?? '퀴즈 생성을 완료하지 못했습니다' : null);
  useEffect(() => {
    if (!panelVisible || tab !== 'quiz' || resultFocus?.tool !== 'quiz') return;
    const { nonce, status } = resultFocus;
    function focus(target: HTMLElement | null) {
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    }
    if (status === 'done') {
      // A fetch already started after this notice (including on mount) is enough.
      if (noticeRead.current.started !== nonce) {
        reload();
        return;
      }
      if (loading) return;
      if (error !== null) {
        if (failedReadFocus.current !== nonce) {
          failedReadFocus.current = nonce;
          focus(heading.current);
        }
        return; // The existing lookup retry can still resolve this notice.
      }
      setShowOptions(false);
      if (latest && selected?.id !== latest.id) {
        setBatchId(latest.id);
        return;
      }
      focus(heading.current);
    } else {
      if (!job.loaded && job.loadError === null) return;
      if (!failureMessage && job.loaded) {
        setGenerationError('백그라운드 작업을 완료하지 못했습니다.');
        return;
      }
      focus(failure.current ?? heading.current);
    }
    takeResultFocus(nonce);
  }, [panelVisible, tab, resultFocus, reload, loading, error, latest, selected, job.loaded, job.loadError, failureMessage, takeResultFocus]);
  const generate = async () => {
    if (!canGenerate) return;
    setStarting(true);
    setGenerationError(null);
    try {
      const { jobId } = await api<{ jobId: string }>(`/api/papers/${paper.id}/quiz`, { method: 'POST' });
      job.attach(jobId);
    } catch (e) {
      setGenerationError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };
  return <div className="flex min-h-full flex-col">
    <div className="space-y-2 border-b border-line px-3 py-3">
      <h2 ref={heading} tabIndex={-1} className="text-[14px] font-semibold text-fg">논문 이해도 퀴즈</h2>
      <div className="flex flex-wrap items-center gap-2">
        {batches.length > 0 && <label className="flex items-center gap-2 text-[12px] text-fg-muted">문항 묶음
          <select aria-label="퀴즈 묶음" aria-describedby={batches.length > 1 ? batchWarning : undefined} className={`${inputCls} !w-auto`} value={selected?.id ?? ''} onChange={(e) => setBatchId(e.target.value)}>
            {batches.map((b, i) => <option key={b.id} value={b.id}>{i + 1}차 · 10문항 · {b.createdAt.slice(0, 10)}</option>)}
          </select>
        </label>}
        {selected && <button className={smallBtnCls} aria-expanded={showOptions} aria-controls="quiz-generation" onClick={() => setShowOptions((open) => !open)}>문항 추가 옵션</button>}
        {batches.length > 0 && <span className="text-[12px] text-fg-muted">누적 {batches.length * QUIZ_BATCH_SIZE}문항</span>}
      </div>
      {batches.length > 1 && <p id={batchWarning} className="text-[12px] text-fg-muted">문항 묶음을 바꾸면 현재 선택한 답이 초기화됩니다.</p>}
      <div id="quiz-generation" hidden={!!selected && !showOptions} className="space-y-2">
        {data && (!selected || showOptions) && <>
          <p className="text-[12.5px] text-fg-muted">10문항 · 4지선다 · 정답 1개 · 시간 제한 없음. 새 묶음을 추가해도 이전 문항은 보관됩니다.</p>
          <p className="text-[12px] text-fg-muted">보기를 고르면 정답·해설·원문 근거가 나옵니다. 다시 풀기에는 AI를 쓰지 않으며, 선택한 답은 저장하지 않습니다.</p>
          <AiUsageNotice profile="heavy" requests={1} detail="10문항 묶음을 새로 생성할 때만 AI를 사용합니다." />
          <button className={primaryBtnCls} disabled={!canGenerate} onClick={() => void generate()}>
            {starting ? '요청 중…' : selected ? '추가 10문항 만들기' : failureMessage ? '다시 생성' : '10문항 만들기'}
          </button>
          {!hasText && <p className="text-[13px] text-fg-muted">퀴즈를 만들 PDF 본문이 없습니다. 본문을 불러온 뒤 다시 시도하세요.</p>}
        </>}
      </div>
      {failureMessage && <p ref={failure} tabIndex={-1} role="alert" className="text-[13px] text-danger">퀴즈 생성 실패: {failureMessage}</p>}
      {job.running && <JobBar job={job.job} onCancel={() => void job.cancel()} label="퀴즈 10문항 생성 중…" />}
      <ResultLoadFeedback label="퀴즈" loading={loading} error={error} reload={reload} />
      <JobLookupFeedback job={job} showLoading={!loading && !error} />
    </div>
    {selected && <QuizBatchView key={`${paper.id}:${selected.id}`} batch={selected} />}
  </div>;
}

function QuizBatchView({ batch }: { batch: QuizBatch }) {
  const { blocks } = usePaper();
  const { revealSource, jumpToPage } = useViewer();
  const [answers, setAnswers] = useState<(number | null)[]>(() => Array(batch.questions.length).fill(null));
  const answered = answers.filter((v) => v !== null).length;
  const source = (s: QuizSource) => {
    const block = blocks?.find((b) => b.idx === s.blockIdx && b.page === s.page && b.text.slice(s.start, s.end) === s.quote);
    if (block) revealSource(block, s.start, s.end);
    else jumpToPage(s.page);
  };
  return <div className="space-y-4 p-3">
    <div className="flex flex-wrap items-center gap-2 text-[12px] text-fg-muted">
      <ModelBadge by={batch.by} />
      <span>생성 {batch.createdAt.slice(0, 10)}</span>
      <span>{answered} / {QUIZ_BATCH_SIZE}문항 선택</span>
      <button className={smallBtnCls} disabled={answered === 0} onClick={() => setAnswers(Array(batch.questions.length).fill(null))}>AI 없이 다시 풀기</button>
    </div>
    {batch.questions.map((q, index) => {
      const selectedIndex = answers[index];
      const revealed = selectedIndex !== null;
      const correct = selectedIndex === q.correctIndex;
      return <fieldset key={q.id} className="min-w-0 rounded-lg border border-line bg-surface p-3">
        <legend className="max-w-full px-1 text-[13px] font-semibold text-fg">문항 {index + 1}</legend>
        <Markdown text={q.question} />
        <div className="mt-3 space-y-2">
          {q.choices.map((choice, choiceIndex) => <label key={choiceIndex} className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-[13px] ${revealed && q.correctIndex === choiceIndex ? 'border-accent bg-accent-soft text-fg' : revealed && selectedIndex === choiceIndex ? 'border-danger/40 bg-danger-soft text-fg' : 'border-line text-fg'}`}>
            <input type="radio" name={`quiz-${q.id}`} value={choiceIndex} checked={selectedIndex === choiceIndex} className="mt-1 accent-accent" onChange={() => setAnswers((previous) => previous.map((v, i) => i === index ? choiceIndex : v))} />
            <span className="min-w-0 flex-1"><span className="mr-1 text-fg-muted">{choiceIndex + 1}.</span>{choice}{revealed && q.correctIndex === choiceIndex && <strong className="ml-2 text-accent">정답</strong>}{revealed && !correct && selectedIndex === choiceIndex && <span className="ml-2 text-danger">선택한 오답</span>}</span>
          </label>)}
        </div>
        {revealed && <div className="mt-3 space-y-2 border-t border-line pt-3">
          <p role="status" className={`text-[13px] font-semibold ${correct ? 'text-accent' : 'text-danger'}`}>{correct ? '정답입니다' : '오답입니다'} · 정답 {q.correctIndex + 1}번: {q.choices[q.correctIndex]}</p>
          <Markdown text={q.explanation} />
          <button className={smallBtnCls} onClick={() => source(q.source)}>원문 p.{q.source.page} 보기</button>
          <blockquote className="border-l-2 border-line pl-3 text-[12px] text-fg-muted">{q.source.quote}</blockquote>
        </div>}
      </fieldset>;
    })}
  </div>;
}
