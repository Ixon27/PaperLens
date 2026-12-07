import { useCallback, useEffect, useState } from 'react';
import type { SyncConflictContent, SyncConflictPage, SyncConflictSummary } from '../../shared/sync-conflicts';
import { api } from '../api';
import type { SyncStatusDto } from '../types';
import { btnCls, primaryBtnCls, smallGhostBtnCls } from './Dialog';
import { SettingsRow, SettingsSection } from './SettingsRows';
import { useCopy } from './Toast';

const when = (iso: string) => new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const CONFLICT_LABELS: Record<string, string> = {
  folder: '폴더', paper: '논문 기록', folder_assignment: '논문의 폴더 지정',
  thread: '토론', message: '토론 메시지', highlight: '하이라이트·메모',
  artifact: '생성 결과', figure: '인터랙티브 그림', term: '용어', translation: '문단 번역',
};
const ARTIFACT_LABELS: Record<string, string> = {
  summary: '요약', analysis: '심층 분석', mindmap: '마인드맵', lineage: '연구 계보',
  quiz: '퀴즈', presentation: '발표 준비', references: '참고문헌',
  'addon-gap': '연구 공백', 'addon-critique': '비판적 검토', 'addon-questions': '토론 질문',
};

function conflictLabel(item: SyncConflictSummary): string {
  if (item.entity === 'artifact' && Object.hasOwn(ARTIFACT_LABELS, item.key)) return ARTIFACT_LABELS[item.key];
  if (item.entity === 'artifact' && item.key.startsWith('comparison:')) return '논문 비교';
  const label = Object.hasOwn(CONFLICT_LABELS, item.entity) ? CONFLICT_LABELS[item.entity] : '동기화 항목';
  if (item.itemName) return `${label} · ${item.itemName}`;
  if (item.entity === 'translation' && /^\d+$/.test(item.key) && Number.isSafeInteger(Number(item.key) + 1)) {
    return `${label} · ${Number(item.key) + 1}번째 문단`;
  }
  return label;
}

type ConflictField = readonly [key: string, label: string];
const PAPER_FIELDS: readonly ConflictField[] = [
  ['title', '논문 제목'], ['abstract', '초록'], ['journal', '학술지'], ['doi', 'DOI'],
];
const CONTENT_FIELDS: Record<string, readonly ConflictField[]> = {
  paper: PAPER_FIELDS,
  folder: [['name', '폴더 이름']],
  thread: [['title', '토론 제목']],
  message: [['content', '메시지'], ['quote', '인용']],
  highlight: [['note', '메모'], ['text', '하이라이트']],
  artifact: [['content', '생성 결과']],
  term: [['term', '용어'], ['ko', '한국어'], ['definition', '정의'], ['in_paper', '논문에서의 쓰임']],
  translation: [['ko', '번역']],
};

function readableContent(item: SyncConflictSummary, raw: string): string {
  const fields = Object.hasOwn(CONTENT_FIELDS, item.entity) ? CONTENT_FIELDS[item.entity] : undefined;
  if (!fields) return '';
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return ''; // Older or unusable records can still be copied verbatim.
  }
  // A paper deletion stores the whole paper's row map, rather than just its metadata row.
  const row = item.entity === 'paper' ? data?.paper?._ ?? data : data;
  return fields.flatMap(([key, label]) => {
    const text: unknown = row?.[key];
    return typeof text === 'string' && text.trim() ? [`${label}\n${text}`] : [];
  }).join('\n\n');
}

function ConflictText({ text }: { text: string }) {
  const limit = 12_000;
  return (
    <>
      <pre tabIndex={0} className="max-h-52 overflow-auto rounded-lg bg-sunken p-2 text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">{text.length > limit ? text.slice(0, limit) + '…' : text}</pre>
      {text.length > limit && <p className="text-[11px] text-fg-muted">미리보기입니다. 복사하면 전체 내용이 복사됩니다.</p>}
    </>
  );
}

function ConflictDetail({ item }: { item: SyncConflictSummary }) {
  const [content, setContent] = useState<{ raw: string | null; readable: string }>();
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const copy = useCopy();

  useEffect(() => {
    if (!item.hasContent) return;
    const controller = new AbortController();
    const load = async () => {
      const parts = [];
      let offset: number | null = 0;
      do {
        const chunk: SyncConflictContent = await api(`/api/sync/conflicts/${item.id}?offset=${offset}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (chunk.text === null) {
          setContent({ raw: null, readable: '' });
          return;
        }
        parts.push(chunk.text);
        offset = chunk.nextOffset;
      } while (offset !== null);
      const raw = parts.join('');
      setContent({ raw, readable: readableContent(item, raw) });
    };
    void load().catch((e: unknown) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '이전 내용을 불러오지 못했습니다');
    });
    return () => controller.abort();
  }, [item, attempt]);

  if (!item.hasContent || content?.raw === null) return <p className="text-[12px] text-fg-muted">이 항목에는 보관된 이전 내용이 없습니다.</p>;
  if (error) return (
    <div>
      <p role="alert" className="text-[12px] text-danger">{error}</p>
      <button className={smallGhostBtnCls} onClick={() => { setError(null); setAttempt((n) => n + 1); }}>다시 시도</button>
    </div>
  );
  const raw = content?.raw;
  if (!content || raw == null) return <p role="status" className="text-[12px] text-fg-muted">이전 내용 불러오는 중…</p>;
  return (
    <div className="space-y-2">
      {content.readable ? (
        <>
          <ConflictText text={content.readable} />
          <button className={btnCls} onClick={() => copy(content.readable)}>이전 내용 복사</button>
          <details className="space-y-2">
            <summary className="cursor-pointer text-[12px] text-fg-muted">저장된 원본 기록 (JSON)</summary>
            <ConflictText text={raw} />
            <button className={btnCls} onClick={() => copy(raw)}>원본 기록 복사</button>
          </details>
        </>
      ) : (
        <>
          <p className="text-[12px] text-fg-muted">저장된 원본 기록 (JSON)</p>
          <ConflictText text={raw} />
          <button className={btnCls} onClick={() => copy(raw)}>이전 내용 복사</button>
        </>
      )}
    </div>
  );
}

function ConflictItem({ item }: { item: SyncConflictSummary }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="py-2">
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-[12px] [overflow-wrap:anywhere]">
          <span className="font-medium text-fg">{item.paperTitle || (item.paperId ? `이름을 알 수 없는 논문 (${item.paperId})` : '라이브러리')}</span>
          <span className="ml-2 text-fg-muted">{conflictLabel(item)}</span>
          <time dateTime={item.at} className="ml-2 text-fg-dim">{new Date(item.at).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' })}</time>
        </summary>
        {open && <div className="mt-2"><ConflictDetail item={item} /></div>}
      </details>
    </li>
  );
}

function ConflictHistory() {
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  const [page, setPage] = useState<SyncConflictPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const before = cursors.at(-1);

  useEffect(() => {
    const controller = new AbortController();
    void api<SyncConflictPage>(before == null ? '/api/sync/conflicts' : `/api/sync/conflicts?before=${before}`, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setPage(data); })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '보관 기록을 불러오지 못했습니다');
      });
    return () => controller.abort();
  }, [cursors, before]);

  const showPage = (next: (number | null)[]) => {
    setPage(null);
    setError(null);
    setCursors(next);
  };
  const next = page?.nextBefore;
  return (
    <div className="mt-2 space-y-2">
      {error ? <p role="alert" className="text-[12px] text-danger">{error}</p>
        : !page ? <p role="status" className="text-[12px] text-fg-muted">기록 불러오는 중…</p>
        : page.items.length > 0
          ? <ul className="divide-y divide-line rounded-lg border border-line px-3">{page.items.map((item) => <ConflictItem key={item.id} item={item} />)}</ul>
          : <p className="text-[12px] text-fg-muted">이 기기에 보관된 기록이 없습니다.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button className={smallGhostBtnCls} onClick={() => showPage([null])}>최신 기록 새로고침</button>
        {cursors.length > 1 && <button className={btnCls} onClick={() => showPage(cursors.slice(0, -1))}>이전 페이지</button>}
        {next != null && <button className={btnCls} onClick={() => showPage([...cursors, next])}>다음 페이지</button>}
        {page?.items.length ? <span role="status" className="text-[11px] text-fg-muted">{cursors.length}페이지</span> : null}
      </div>
    </div>
  );
}

function ConflictArchive({ count }: { count: number }) {
  const [open, setOpen] = useState(false);
  return (
    <SettingsRow label="동기화 충돌 기록" description="다른 기기의 최신 변경으로 덮인 이전 내용을 이 기기에만 보관합니다. 기록은 동기화하거나 자동으로 복원하지 않습니다. PDF·그림 파일 자체는 기록에 포함되지 않습니다.">
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-[12px] font-medium text-accent">이 기기에 보관된 기록 {count}건 보기</summary>
        {open && <ConflictHistory />}
      </details>
    </SettingsRow>
  );
}

/** Google Drive sync: sign in through the browser, then the backend syncs every few minutes. */
export function SyncSettings() {
  const [status, setStatus] = useState<SyncStatusDto | null>(null);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await api<SyncStatusDto>('/api/sync/status', { signal });
      if (signal?.aborted) return;
      setStatus(data);
      setStatusError(null);
    } catch (e) {
      if (!signal?.aborted) setStatusError(e instanceof Error ? e.message : '동기화 상태를 확인하지 못했습니다');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const waiting = !!status && (status.syncing || status.loginPending);
  useEffect(() => {
    if (busy || (!waiting && !status?.connected)) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      await refresh(controller.signal);
      if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), waiting ? 1500 : 15_000);
    };
    timer = window.setTimeout(() => void poll(), waiting ? 1500 : 15_000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [waiting, refresh, busy, status?.connected]);

  useEffect(() => {
    if (status && !status.loginPending) setLoginUrl(null);
  }, [status]);

  const act = async (path: 'connect' | 'disconnect' | 'now') => {
    setBusy(true);
    setError(null);
    try {
      if (path === 'connect') {
        setLoginUrl((await api<{ url: string }>('/api/sync/connect', { method: 'POST' })).url);
        await refresh();
      } else {
        setStatus(await api<SyncStatusDto>(`/api/sync/${path}`, { method: 'POST' }));
        setStatusError(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '요청을 처리하지 못했습니다');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = () => {
    if (window.confirm('이 기기의 Google Drive 동기화를 끌까요?\n\n이 기기와 Google Drive에 있는 자료, 이 기기의 충돌 기록은 삭제되지 않습니다. Google 권한이 취소되면 다른 기기에서도 다시 연결해야 할 수 있습니다. AI 계정과 Obsidian 설정은 바뀌지 않습니다.')) void act('disconnect');
  };

  return (
    <SettingsSection
      title="기기 간 동기화"
      note="논문 PDF·번역·분석·하이라이트·대화·용어가 본인 Google Drive의 PaperLens 전용 숨김 폴더에 저장됩니다. Google 로그인 정보는 이 기기에 암호화해 보관합니다. AI 서비스 로그인은 기기마다 따로 연결합니다."
    >
      {!status ? (
        <SettingsRow label="Google Drive" description={statusError ? '상태를 확인하지 못했습니다.' : '확인 중…'}>
          {statusError && <button className={smallGhostBtnCls} onClick={() => void refresh()}>다시 확인</button>}
        </SettingsRow>
      ) : !status.available ? (
        <SettingsRow label="Google Drive" description="데스크톱 앱에서 사용할 수 있습니다." />
      ) : !status.configured ? (
        <SettingsRow label="Google Drive" aside={<span className="text-[11px] text-fg-muted">준비 중</span>} description="이 버전에는 Google 연동 정보가 아직 들어 있지 않아 연결할 수 없습니다." />
      ) : !status.connected ? (
        <SettingsRow
          label="Google Drive"
          aside={<span className="text-[11px] text-fg-muted">{status.loginPending ? '로그인 중' : '연결 안 됨'}</span>}
          description="같은 Google 계정을 연결한 Mac·Windows 기기끼리 논문과 분석 결과를 이어서 볼 수 있습니다."
        >
          {status.loginPending ? (
            <div className="space-y-2">
              <p role="status" className="text-[12px] text-fg-muted">브라우저에서 Google 계정을 고르고 허용하세요. 완료되면 자동으로 첫 동기화를 시작합니다.</p>
              {loginUrl && (
                <a className="text-[12px] text-accent hover:underline" href={loginUrl} target="_blank" rel="noreferrer">
                  브라우저가 열리지 않았다면 여기를 누르세요
                </a>
              )}
            </div>
          ) : (
            <button className={primaryBtnCls} disabled={busy} onClick={() => void act('connect')}>
              Google 계정 연결
            </button>
          )}
        </SettingsRow>
      ) : (
        <SettingsRow
          label="Google Drive"
          aside={<span className="text-[11px] text-fg-muted">{status.syncing ? '동기화 중…' : '연결됨'}</span>}
          description={[
            status.email,
            status.lastSyncAt ? `마지막 동기화 ${when(status.lastSyncAt)}` : '아직 동기화하지 않음',
            status.devices > 1 ? `기기 ${status.devices}대` : null,
          ].filter(Boolean).join(' · ')}
        >
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <button className={btnCls} disabled={busy || status.syncing} onClick={() => void act('now')}>
                {status.syncing ? '동기화 중…' : '지금 동기화'}
              </button>
              <button className={smallGhostBtnCls} disabled={busy} onClick={disconnect}>
                Drive 연결 해제
              </button>
            </div>
            <p className="text-[12px] text-fg-muted">앱이 켜져 있는 동안 5분마다 자동으로 동기화합니다.</p>
          </div>
        </SettingsRow>
      )}
      {status?.available && <ConflictArchive count={status.conflicts} />}
      {(error || statusError || status?.lastError) && (
        <p role="alert" className="px-4 py-3 text-[12px] text-danger">
          {error ?? statusError ?? status?.lastError}
        </p>
      )}
    </SettingsSection>
  );
}
