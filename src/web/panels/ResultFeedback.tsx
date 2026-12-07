import { smallBtnCls } from '../components/Dialog';
import { Spinner } from '../components/JobBar';
import type { JobHandle } from '../state/useJob';

export function ResultLoadFeedback({ label, loading, error, reload }: {
  label: string;
  loading: boolean;
  error: string | null;
  reload(): void;
}) {
  if (error !== null) return <div className="flex flex-wrap items-center gap-2 text-[13px] text-danger">
    <span role="alert">{label} 불러오기 실패: {error}</span>
    <button className={smallBtnCls} type="button" onClick={reload}>다시 불러오기</button>
  </div>;
  return loading ? <div role="status"><Spinner text={`${label} 불러오는 중…`} /></div> : null;
}

export function JobLookupFeedback({ job, showLoading }: { job: JobHandle; showLoading: boolean }) {
  return <ResultLoadFeedback label="작업 상태" error={job.loadError} loading={showLoading && !job.loaded} reload={job.retryLoad} />;
}
