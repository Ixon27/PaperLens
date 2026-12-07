import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { JobLookupFeedback } from '../panels/ResultFeedback';
import { useJob } from '../state/useJob';
import { smallPrimaryBtnCls } from './Dialog';
import { isCancelled, JobBar } from './JobBar';

export function ReferenceExtraction({ paperId, existingJobId, reading, reload }: {
  paperId: string;
  existingJobId?: string;
  reading: boolean;
  reload(): void;
}) {
  const job = useJob('references', { onFinish: (finished) => { if (finished.status === 'done') reload(); } });
  const { attach } = job;
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const canStart = !reading && job.loaded && !job.running;

  useEffect(() => {
    if (existingJobId) attach(existingJobId);
  }, [existingJobId, attach]);

  const start = async () => {
    if (startingRef.current || !canStart) return;
    startingRef.current = true;
    setStarting(true);
    setRequestError(null);
    try {
      const { jobId } = await api<{ jobId: string | null }>(`/api/papers/${paperId}/references`, { method: 'POST' });
      if (jobId) attach(jobId);
      else reload();
    } catch (error) {
      setRequestError(`참고문헌 추출 요청 실패: ${(error as Error).message}`);
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const cancel = async () => {
    setRequestError(null);
    try {
      await job.cancel();
    } catch (error) {
      setRequestError(`추출 취소 실패: ${(error as Error).message}`);
    }
  };

  const retrying = requestError !== null || job.job?.status === 'error';
  return (
    <div className="space-y-1.5 py-1">
      {!job.running && (
        <>
          <p className="text-[12px] leading-relaxed text-fg-muted">
            AI에 PDF에서 추출한 참고문헌 텍스트를 보냅니다. 참고문헌 구간을 찾지 못하면 마지막 30%에 해당하는 페이지의 텍스트를 보냅니다. PDF 파일이나 이미지는 보내지 않습니다.
          </p>
          <button type="button" className={smallPrimaryBtnCls} disabled={!canStart || starting} onClick={() => void start()}>
            {starting ? '요청 중…' : retrying ? 'AI로 참고문헌 추출 다시 시도' : 'AI로 참고문헌 추출'}
          </button>
        </>
      )}
      {requestError && <p role="alert" className="text-[12px] text-danger">{requestError}</p>}
      {isCancelled(job.job) && <p role="status" className="text-[12px] text-fg-muted">참고문헌 추출을 취소했습니다</p>}
      <JobBar job={job.job} onCancel={() => void cancel()} label="참고문헌 추출 중…" />
      <JobLookupFeedback job={job} showLoading={!reading && !job.running} />
    </div>
  );
}
