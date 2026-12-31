import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type MutableRefObject } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  Download,
  Ellipsis,
  FileText,
  FileUp,
  Folder,
  LibraryBig,
  ListFilter,
  Pencil,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { PaperSearchMatch, SearchExcerpt } from '../../shared/paper-search';
import { FIELDS, FIELD_LABELS, isFieldId, type FieldId } from '../../shared/fields';
import { api, ApiError } from '../api';
import { btnCls, Dialog, Field, inputCls, primaryBtnCls } from '../components/Dialog';
import { SETTINGS_SHORTCUT } from '../labels';
import { JobBar } from '../components/JobBar';
import { MetadataDialog } from '../components/MetadataDialog';
import { useToast } from '../components/Toast';
import { ComparisonDialog } from '../components/ComparisonDialog';
import { useGlassRegion } from '../state/glass';
import { forgetReadingPage } from '../state/readingPosition';
import type { FolderDto, PaperDto, SyncStatusDto } from '../types';
import { LibraryReader } from './LibraryReader';
import './Library.css';

type ImportAddition = { title: string; folder: Pick<FolderDto, 'id' | 'name'>; undoToken: string };
type ImportResult = { paperId: string; folderIds: string[]; duplicate?: boolean; addition?: ImportAddition };
type UploadResult = { name: string } & (ImportResult | { error: string; retryable: boolean });

type FieldFilter = 'all' | 'unconfirmed' | FieldId;
type ReadingFilter = 'all' | 'starred' | PaperDto['readStatus'];
export type LibraryView = { q: string; filter: FieldFilter; reading: ReadingFilter; paperId?: string };
type LibraryData = { papers: PaperDto[]; folders: FolderDto[] };
type SearchResult = { query: string } & ({ papers: PaperDto[] } | { error: string });
type ImportContext = { folder: string; destination?: string; destinationName: string; field: FieldId | null };
type ImportFailure = { message: string; file?: File };
type ImportFeedback = {
  kind: 'link' | 'pdf';
  context: ImportContext;
  note?: string;
  failures: ImportFailure[];
  additions?: ImportAddition[];
  linkPaperId?: string;
};
type Sort = 'recent' | 'added' | 'title';
const SORTS: { id: Sort; label: string }[] = [
  { id: 'recent', label: '최근 열람 순' },
  { id: 'added', label: '최근 추가 순' },
  { id: 'title', label: '제목 순' },
];
const SORT_KEY = 'pr.librarySort';
const isSort = (v: unknown): v is Sort => SORTS.some((s) => s.id === v);

const READ_STATUSES: Record<PaperDto['readStatus'], string> = {
  unread: '안 읽음',
  reading: '읽는 중',
  read: '읽음',
};
const SEARCH_SOURCES = { title: '제목', authors: '저자', body: '본문', highlight: '하이라이트', note: '메모' };
const readingLabel = (value: Exclude<ReadingFilter, 'all'>) => value === 'starred' ? '별표' : READ_STATUSES[value];
const readHref = (id: string) => `/paper/${id}?view=read`;

const FIELD_FOLDERS = [
  ...FIELDS.map((field) => ({ id: fieldFolderId(field), name: FIELD_LABELS[field] })),
  { id: fieldFolderId(null), name: '분야 미정' },
];

function libraryField(p: Pick<PaperDto, 'field' | 'fieldSuggested'>): FieldId | null {
  return p.field ?? p.fieldSuggested;
}

function fieldFolderId(field: FieldId | null) {
  return `field:${field ?? 'unknown'}`;
}

function fieldLabel(p: PaperDto) {
  const field = libraryField(p);
  return field ? `${p.field ? '' : '추천: '}${FIELD_LABELS[field]}` : '분야 미정';
}

export function matchesFolder(p: PaperDto, folder: string): boolean {
  if (folder === 'all') return true;
  if (folder.startsWith('field:')) return folder === fieldFolderId(libraryField(p));
  return folder === 'unfiled' ? !p.folderIds.length : p.folderIds.includes(folder);
}

export function authorShort(p: Pick<PaperDto, 'authors'>): string {
  if (!p.authors.length) return '';
  return p.authors.length > 1 ? `${p.authors[0].family} et al.` : p.authors[0].family;
}

/** Upload PDFs; returns per-file results. */
export async function uploadPdfBatch(files: File[], field: FieldId | null, folderId?: string | null) {
  const successes: ImportResult[] = [];
  const failures: ImportFailure[] = [];
  const pdfs: File[] = [];
  for (const file of files) {
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) pdfs.push(file);
    else failures.push({ message: `${file.name}: PDF 파일만 가져올 수 있습니다` });
  }
  if (!pdfs.length) return { successes, failures };
  const fd = new FormData();
  for (const file of pdfs) fd.append('file', file);
  if (field) fd.append('field', field);
  if (folderId !== undefined) fd.append('folderId', folderId ?? '');
  try {
    const results = await api<UploadResult[]>('/api/papers/upload', { method: 'POST', body: fd });
    results.forEach((result, index) => {
      if ('error' in result) failures.push({ message: `${result.name}: ${result.error}`, file: result.retryable ? pdfs[index] : undefined });
      else successes.push(result);
    });
  } catch (error) {
    const retryable = !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
    for (const file of pdfs) failures.push({ message: `${file.name}: ${(error as Error).message}`, file: retryable ? file : undefined });
  }
  return { successes, failures };
}

const isPdfDrag = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

/** `오늘`, `어제`, `3일 전`, then a calendar date. */
function openedLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(today) - day(d)) / 86_400_000);
  if (days <= 0) return '오늘';
  if (days === 1) return '어제';
  if (days < 7) return `${days}일 전`;
  return d.getFullYear() === today.getFullYear()
    ? `${d.getMonth() + 1}월 ${d.getDate()}일`
    : `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}

const PAPER_SORT = {
  added: (a: PaperDto, b: PaperDto) => b.createdAt.localeCompare(a.createdAt),
  title: (a: PaperDto, b: PaperDto) => a.title.localeCompare(b.title, 'ko'),
};

function isJobRunning(paper: PaperDto) {
  return paper.job?.status === 'running' || paper.job?.status === 'queued';
}

function closeDisclosure(event: MouseEvent<HTMLButtonElement>) {
  const disclosure = event.currentTarget.closest('details');
  if (!disclosure) return;
  disclosure.open = false;
  disclosure.querySelector('summary')?.focus();
}

function collapseOnEscape(event: KeyboardEvent<HTMLDetailsElement>) {
  if (event.key !== 'Escape' || !event.currentTarget.open) return;
  event.stopPropagation();
  event.currentTarget.open = false;
  event.currentTarget.querySelector('summary')?.focus();
}

const COMPACT_LIBRARY = '(max-width: 740px)';
const isCompactLibrary = () => window.matchMedia(COMPACT_LIBRARY).matches;
function subscribeCompactLibrary(onChange: () => void) {
  const media = window.matchMedia(COMPACT_LIBRARY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

export function Library({ sidebarOpen, viewState, onOpenSettings, onToggleSidebar }: {
  sidebarOpen: boolean;
  viewState: MutableRefObject<LibraryView>;
  onOpenSettings(): void;
  onToggleSidebar(): void;
}) {
  const navigationGlass = useGlassRegion('navigation');
  const controlsGlass = useGlassRegion('controls');
  const [location, navigate] = useLocation();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const folder = params.get('folder') || 'all';
  const resumeId = params.get('comparison') || undefined;
  const resumeJobId = params.get('comparisonJob') || undefined;
  const resumeAnchor = params.get('claim') || undefined;
  params.delete('comparison');
  params.delete('comparisonJob');
  params.delete('claim');
  const libraryHref = params.size ? `${location}?${params}` : location;
  const [data, setData] = useState<LibraryData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null);
  const [view, setView] = useState(viewState.current);
  const { q, reading } = view;
  const fieldFolder = FIELD_FOLDERS.find((item) => item.id === folder);
  const filter = fieldFolder ? 'all' : view.filter;
  const compact = useSyncExternalStore(subscribeCompactLibrary, isCompactLibrary);
  const [disclosure, setDisclosure] = useState<'auto' | 'open' | 'closed'>('auto');
  useLayoutEffect(() => { viewState.current = view; }, [view, viewState]);
  const [sort, setSort] = useState<Sort>(() => {
    const stored = localStorage.getItem(SORT_KEY);
    return isSort(stored) ? stored : 'recent';
  });
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [exportOpen, setExportOpen] = useState(false);
  const [comparisonIds, setComparisonIds] = useState<string[] | null>(null);
  const [folderEditor, setFolderEditor] = useState<FolderDto | 'new' | null>(null);
  const [editingPaper, setEditingPaper] = useState<PaperDto | null>(null);
  const [managing, setManaging] = useState<{ papers: PaperDto[]; hiddenCount: number } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [input, setInput] = useState('');
  const [importField, setImportField] = useState<FieldId | 'auto'>(() => {
    const stored = localStorage.getItem('pr.importField');
    return isFieldId(stored) ? stored : 'auto';
  });
  const [importing, setImporting] = useState<'link' | 'pdf' | null>(null);
  const [importFeedback, setImportFeedback] = useState<ImportFeedback | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [drop, setDrop] = useState(false);
  const importInFlight = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const settingsTitle = window.paperReaderDesktop ? `설정 (${SETTINGS_SHORTCUT})` : '설정';
  const headingRef = useRef<HTMLHeadingElement>(null);
  const selectionRef = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLElement>(null);
  const startSelectionRef = useRef<HTMLButtonElement>(null);
  const backToListRef = useRef<HTMLButtonElement>(null);
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const libraryRequest = useRef<AbortController | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const toast = useToast();

  const query = q.trim();
  const queryRef = useRef(query);
  queryRef.current = query;
  const folders = data?.folders ?? [];
  const currentFolder = folder.startsWith('field:') ? undefined : folders.find((item) => item.id === folder);
  const needsFolder = folder !== 'all' && folder !== 'unfiled' && !fieldFolder && !currentFolder;
  const destination = currentFolder?.id;
  const destinationName = currentFolder ? `내 폴더에 추가: ${currentFolder.name}` : '내 폴더 미지정 · 기존 논문의 소속 유지';
  const importFieldLabel = importField === 'auto' ? '나중에 선택' : FIELD_LABELS[importField];
  const title = folder === 'all'
    ? reading === 'all' ? '전체 논문' : readingLabel(reading)
    : folder === 'unfiled' ? '내 폴더 미지정' : fieldFolder?.name ?? currentFolder?.name ?? '폴더';

  const chooseFolder = (id: string) => {
    const params = new URLSearchParams(search);
    if (id === 'all') params.delete('folder');
    else params.set('folder', id);
    const suffix = params.toString();
    navigate(suffix ? `${location}?${suffix}` : location, { replace: true });
  };

  const chooseCollection = (reading: ReadingFilter) => {
    chooseFolder('all');
    setView((previous) => ({ ...previous, filter: 'all', reading }));
  };
  const openFolder = (id: string) => {
    chooseFolder(id);
    setView((previous) => ({ ...previous, filter: 'all', reading: 'all' }));
  };

  const loadLibrary = useCallback(async () => {
    libraryRequest.current?.abort();
    const controller = new AbortController();
    libraryRequest.current = controller;
    try {
      const [papers, folders] = await Promise.all([
        api<PaperDto[]>('/api/papers', { signal: controller.signal }),
        api<FolderDto[]>('/api/folders', { signal: controller.signal }),
      ]);
      if (controller.signal.aborted) return;
      setData({ papers, folders });
      setLoadError('');
      setSelected((previous) => {
        if (!previous.size) return previous;
        const present = new Set<string>();
        for (const { id } of papers) if (previous.has(id)) present.add(id);
        if (present.size === previous.size) return previous;
        const kept = new Set<string>();
        for (const id of previous) if (present.has(id)) kept.add(id);
        return kept;
      });
      return papers;
    } catch (error) {
      if (!controller.signal.aborted) setLoadError((error as Error).message);
    }
  }, []);

  const loadSearch = useCallback(async (value: string) => {
    searchRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    try {
      const papers = await api<PaperDto[]>(`/api/papers?q=${encodeURIComponent(value)}`, { signal: controller.signal });
      if (!controller.signal.aborted) setSearchResult({ query: value, papers });
    } catch (error) {
      if (!controller.signal.aborted) setSearchResult({ query: value, error: (error as Error).message });
    }
  }, []);

  const reload = useCallback(async () => {
    if (!mounted.current) return;
    const value = queryRef.current;
    await Promise.all([loadLibrary(), value ? loadSearch(value) : undefined]);
  }, [loadLibrary, loadSearch]);

  useEffect(() => {
    mounted.current = true;
    void loadLibrary();
    return () => {
      mounted.current = false;
      libraryRequest.current?.abort();
      searchRequest.current?.abort();
    };
  }, [loadLibrary]);

  useEffect(() => {
    setSearchResult(null);
    if (!query) return;
    const timer = setTimeout(() => void loadSearch(query), 300);
    return () => {
      clearTimeout(timer);
      searchRequest.current?.abort();
    };
  }, [query, loadSearch]);

  const hasRunningJobs = data?.papers.some(isJobRunning) ?? false;
  useEffect(() => {
    if (!hasRunningJobs) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await reload();
      if (active) timer = setTimeout(() => void poll(), 2000);
    };
    timer = setTimeout(() => void poll(), 2000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [hasRunningJobs, reload]);

  // Sync status is optional. A changed timestamp refreshes the current view, not the previous search.
  useEffect(() => {
    let seen: string | null | undefined;
    const controller = new AbortController();
    const check = async () => {
      try {
        const { changedAt } = await api<SyncStatusDto>('/api/sync/status', { signal: controller.signal });
        if (!controller.signal.aborted && seen !== undefined && changedAt !== seen) void reload();
        seen = changedAt;
      } catch {
        // Sync does not determine whether the local library is readable.
      }
    };
    void check();
    const timer = setInterval(() => void check(), 30_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [reload]);

  const sortedAll = useMemo(() => {
    if (!data) return [];
    // Recent uses server order and does not need a copy.
    return sort === 'recent' ? data.papers : [...data.papers].sort(PAPER_SORT[sort]);
  }, [data, sort]);
  const { folderCounts, readingCounts } = useMemo(() => {
    const folderCounts = new Map<string, number>();
    const readingCounts = { starred: 0, reading: 0 };
    const count = (id: string) => folderCounts.set(id, (folderCounts.get(id) ?? 0) + 1);
    for (const paper of data?.papers ?? []) {
      count(fieldFolderId(libraryField(paper)));
      if (!paper.folderIds.length) count('unfiled');
      for (const id of paper.folderIds) count(id);
      if (paper.readStatus === 'reading') readingCounts.reading++;
      if (paper.starred) readingCounts.starred++;
    }
    return { folderCounts, readingCounts };
  }, [data]);
  const matched = query && searchResult?.query === query ? searchResult : null;
  const searchError = matched && 'error' in matched ? matched.error : '';
  const list = query ? (matched && 'papers' in matched ? matched.papers : null) : sortedAll;
  const visible = useMemo(() => {
    if (!list) return [];
    const hasRestrictions = folder !== 'all' || filter !== 'all' || reading !== 'all';
    const filtered = hasRestrictions ? list.filter((p) =>
      matchesFolder(p, folder) &&
      (filter === 'all' || (filter === 'unconfirmed' ? p.field === null : libraryField(p) === filter)) &&
      (reading === 'all' || (reading === 'starred' ? p.starred : p.readStatus === reading)),
    ) : list;
    if (!query || sort === 'recent') return filtered;
    return hasRestrictions ? filtered.sort(PAPER_SORT[sort]) : [...filtered].sort(PAPER_SORT[sort]);
  }, [list, folder, filter, reading, query, sort]);

  const matchingCount = selected.size ? visible.reduce((count, p) => count + Number(selected.has(p.id)), 0) : 0;
  const hiddenCount = selected.size - matchingCount;
  const canCompare = selected.size >= 2 && selected.size <= 4;
  const hasFilters = filter !== 'all' || reading !== 'all';
  const searching = !!query && !matched;
  const listReady = !!data && !needsFolder && !searching && !searchError;
  const outsideMatches = listReady && query && list ? list.length - visible.length : 0;
  const canSelect = listReady && visible.length > 0;
  const folderTotal = folder === 'all' ? sortedAll.length : folderCounts.get(folder) ?? 0;
  const activeIndex = listReady ? visible.findIndex((paper) => paper.id === view.paperId) : -1;
  const retainedPreview = activeIndex < 0 && (searching || searchError || selectionMode)
    ? data?.papers.find((paper) => paper.id === view.paperId)
    : undefined;
  const active = retainedPreview ?? (listReady ? visible[activeIndex] ?? visible[0] : undefined);
  const activeId = active?.id;
  const showCompactPreview = compact && disclosure === 'open' && activeId !== undefined && !selectionMode;
  const expanded = !compact && disclosure !== 'closed' && !selectionMode;
  const comparisonPapers = useMemo(() => comparisonIds?.flatMap((id) => {
    const paper = data?.papers.find((paper) => paper.id === id);
    return paper ? [paper] : [];
  }), [comparisonIds, data]);
  useLayoutEffect(() => {
    if (listReady && activeIndex < 0) setDisclosure('auto');
    if (activeId && activeId !== view.paperId) setView((previous) => ({ ...previous, paperId: activeId }));
  }, [activeId, view.paperId, listReady, activeIndex]);
  useLayoutEffect(() => {
    const list = listRef.current;
    const row = activeId ? list?.querySelector<HTMLElement>('[data-active]') : null;
    if (!list?.clientHeight || !row) return;
    const top = row.offsetTop;
    const bottom = top + Math.min(row.offsetHeight, list.clientHeight);
    if (list.scrollTop > top) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [activeId, activeIndex, selectionMode, showCompactPreview, expanded, sort]);
  const activatePaper = (id: string) => {
    const current = activeId === id;
    if (!current) setView((previous) => ({ ...previous, paperId: id }));
    setDisclosure(current && expanded ? 'closed' : 'open');
    if (compact) requestAnimationFrame(() => backToListRef.current?.focus({ preventScroll: true }));
  };
  const backToList = () => {
    setDisclosure('auto');
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>('[data-active] .library-row-main')?.focus({ preventScroll: true }));
  };
  const clearSearch = () => {
    setView((previous) => ({ ...previous, q: '' }));
    searchRef.current?.focus();
  };
  const clearFilters = () => {
    setView((previous) => ({ ...previous, filter: 'all', reading: 'all' }));
    searchRef.current?.focus();
  };
  const widenSearch = () => {
    chooseFolder('all');
    clearFilters();
  };

  const doImport = useCallback(async (source: string | File[], previous?: ImportFeedback) => {
    if ((needsFolder && !previous) || undoing || importInFlight.current) return;
    const kind = typeof source === 'string' ? 'link' : 'pdf';
    const context = previous?.context ?? { folder, destination, destinationName, field: importField === 'auto' ? null : importField };
    const initialView = viewState.current;
    importInFlight.current = true;
    setImporting(kind);
    if (!previous) setImportFeedback(null);
    try {
      const { successes, failures: newFailures } = typeof source === 'string'
        ? { successes: [await api<ImportResult>('/api/papers/import', {
          method: 'POST',
          json: { input: source, field: context.field, folderId: context.destination },
        })], failures: [] }
        : await uploadPdfBatch(source, context.field, context.destination);
      const failures = previous ? [...previous.failures.filter(({ file }) => !file), ...newFailures] : newFailures;
      if (!mounted.current) return;
      const additions = previous?.additions?.slice() ?? [];
      let imported = 0;
      let redirected = 0;
      for (const result of successes) {
        if (!result.duplicate) imported++;
        if (result.addition) additions.push(result.addition);
        if (context.destination && !result.folderIds.includes(context.destination)) redirected++;
      }
      const duplicates = successes.length - imported;
      const note = [
        previous?.note,
        imported > 0 && `${imported}편을 가져왔습니다`,
        duplicates > 0 && `이미 있던 논문 ${duplicates}개를 확인했습니다`,
        redirected > 0 && `대상 폴더가 없어 ${redirected}편을 해당 폴더에 추가하지 못했습니다`,
      ].filter(Boolean).join(' · ');
      const paper = successes.find((result) => !result.duplicate) ?? successes[0];
      setImportFeedback({ kind, context, note, failures, additions, linkPaperId: kind === 'link' ? paper?.paperId : undefined });
      if (!paper) return;
      if (kind === 'link') setInput('');

      const papers = await loadLibrary();
      if (!mounted.current) return;
      const importedPaper = papers?.find(({ id }) => id === paper.paperId);
      const current = viewState.current;
      if (folderRef.current === context.folder && current.q === initialView.q && current.filter === initialView.filter &&
          current.reading === initialView.reading && (!initialView.paperId || current.paperId === initialView.paperId) &&
          importedPaper && matchesFolder(importedPaper, context.folder)) {
        setView({ q: '', filter: 'all', reading: 'all', paperId: paper.paperId });
        if (!failures.length) setDisclosure('auto');
      } else if (queryRef.current) {
        void loadSearch(queryRef.current);
      }
      setImportOpen(false);
    } catch (error) {
      if (mounted.current) setImportFeedback({ kind, context, failures: [{ message: (error as Error).message }] });
    } finally {
      importInFlight.current = false;
      if (mounted.current) setImporting(null);
    }
  }, [destination, destinationName, folder, importField, loadLibrary, loadSearch, needsFolder, undoing, viewState]);

  const retryPdfFiles = (files: File[]) => {
    if (importFeedback) void doImport(files, importFeedback);
  };
  const pickPdfs = () => fileRef.current?.click();
  const pdfPicker = <input ref={fileRef} type="file" accept=".pdf,application/pdf" multiple hidden onChange={(event) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length) void doImport(files);
  }} />;

  const undoAdditions = async () => {
    if (!importFeedback?.additions?.length || undoing) return;
    setUndoing(true);
    try {
      const tokens = importFeedback.additions.map(({ undoToken }) => undoToken);
      const { restored } = await api<{ restored: string[] }>('/api/papers/import/undo-additions', {
        method: 'POST', json: { tokens },
      });
      const skipped = tokens.length - restored.length;
      setImportFeedback({
        ...importFeedback,
        additions: undefined,
        note: [
          restored.length > 0 && `${restored.length}편의 폴더 추가를 취소했습니다`,
          skipped > 0 && `이미 소속이 변경된 ${skipped}편은 그대로 두었습니다`,
        ].filter(Boolean).join(' · '),
      });
      void reload();
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
    } finally {
      setUndoing(false);
    }
  };

  useEffect(() => {
    let depth = 0;
    const canDrop = () => !needsFolder && !undoing && !importInFlight.current && !document.querySelector('dialog[open]:not(:has(.library-import)), [role="dialog"][aria-modal="true"]');
    const enter = (event: DragEvent) => {
      if (!isPdfDrag(event)) return;
      event.preventDefault();
      if (canDrop()) {
        depth++;
        setDrop(true);
      }
    };
    const over = (event: DragEvent) => {
      if (!isPdfDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = canDrop() ? 'copy' : 'none';
    };
    const leave = () => {
      if (!depth) return;
      depth--;
      if (!depth) setDrop(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!isPdfDrag(event)) return;
      event.preventDefault();
      depth = 0;
      setDrop(false);
      if (!canDrop()) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) void doImport(files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', onDrop);
    };
  }, [doImport, needsFolder, undoing]);

  const remove = async (paper: PaperDto) => {
    if (!confirm(`이 논문을 삭제할까요?\n${paper.title}\n\nPDF, 하이라이트, 분석, 토론과 설명도 삭제됩니다.`)) return;
    try {
      await api(`/api/papers/${paper.id}`, { method: 'DELETE' });
      forgetReadingPage(paper.id);
      headingRef.current?.focus({ preventScroll: true });
      void reload();
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
    }
  };

  const manageIds = (ids: ReadonlySet<string>) => {
    if (!data) return;
    setManaging({
      papers: data.papers.filter((paper) => ids.has(paper.id)),
      hiddenCount: selectionMode && !searching && !searchError ? hiddenCount : 0,
    });
  };

  const actions = active && (expanded || showCompactPreview) ? (
    <PaperActions
      key={`actions-${active.id}`}
      paper={active}
      onChanged={reload}
      onEdit={() => setEditingPaper(active)}
      onManage={() => manageIds(new Set([active.id]))}
      onDelete={() => void remove(active)}
    />
  ) : null;

  const deleteFolder = async () => {
    if (!currentFolder || !confirm(`“${currentFolder.name}” 폴더를 삭제할까요?\n논문과 다른 폴더의 소속은 그대로 남습니다.`)) return;
    try {
      await api(`/api/folders/${currentFolder.id}`, { method: 'DELETE' });
      if (!mounted.current) return;
      if (folderRef.current === currentFolder.id) {
        chooseCollection('all');
        headingRef.current?.focus({ preventScroll: true });
      }
      void reload();
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
    }
  };

  return (
    <div className="library-workspace" data-compact-preview={showCompactPreview || undefined}>
      <button
        className="library-quiet library-icon library-sidebar-toggle no-drag"
        aria-label={sidebarOpen ? '사이드바 닫기' : '사이드바 열기'}
        title={sidebarOpen ? '사이드바 닫기' : '사이드바 열기'}
        aria-expanded={sidebarOpen}
        aria-controls="library-folders"
        onClick={onToggleSidebar}
      >
        <PanelLeft size={18} aria-hidden />
      </button>
      <aside ref={navigationGlass} id="library-folders" className="library-sidebar" hidden={!sidebarOpen}>
        <div className="library-sidebar-brand app-drag">PaperLens</div>
        <nav className="library-sidebar-nav" aria-label="라이브러리 탐색">
          <div className="library-folder-heading"><h2>라이브러리</h2></div>
          <FolderItem icon={LibraryBig} name="전체 논문" current={folder === 'all' && reading === 'all'} count={data?.papers.length} onSelect={() => chooseCollection('all')} />
          <FolderItem icon={Star} name="별표" current={folder === 'all' && reading === 'starred'} count={data ? readingCounts.starred : undefined} onSelect={() => chooseCollection('starred')} />
          <FolderItem icon={BookOpen} name="읽는 중" current={folder === 'all' && reading === 'reading'} count={data ? readingCounts.reading : undefined} onSelect={() => chooseCollection('reading')} />
          <div className="library-folder-heading library-folder-group"><h2>분야별</h2></div>
          {FIELD_FOLDERS.map((item) => (folderCounts.has(item.id) || folder === item.id) && (
            <FolderItem key={item.id} icon={Folder} name={item.name} current={folder === item.id} count={folderCounts.get(item.id) ?? 0} onSelect={() => openFolder(item.id)} />
          ))}
          <div className="library-folder-heading library-folder-group">
            <h2>내 폴더</h2>
            <button className="library-quiet library-icon" aria-label="새 폴더 만들기" title="새 폴더 만들기" onClick={() => setFolderEditor('new')}>
              <Plus size={16} aria-hidden />
            </button>
          </div>
          {folders.map((item) => (
            <FolderItem key={item.id} icon={Folder} name={item.name} current={folder === item.id} count={folderCounts.get(item.id) ?? 0} onSelect={() => openFolder(item.id)} />
          ))}
          <FolderItem icon={Folder} name="내 폴더 미지정" current={folder === 'unfiled'} count={data ? folderCounts.get('unfiled') ?? 0 : undefined} onSelect={() => openFolder('unfiled')} />
        </nav>
        <div className="library-sidebar-footer">
          <button className="library-folder-item" title={settingsTitle} onClick={onOpenSettings}>
            <Settings size={17} aria-hidden /> <span>설정</span>
          </button>
        </div>
      </aside>
      <header className="library-heading app-drag">
        <h1 ref={headingRef} tabIndex={-1} title={title}>{title}</h1>
        {!sidebarOpen && (
          <button className="library-quiet library-icon library-header-settings" aria-label="설정" title={settingsTitle} onClick={onOpenSettings}>
            <Settings size={17} aria-hidden />
          </button>
        )}
        <button
          ref={controlsGlass}
          type="button"
          className="library-quiet library-glass-tools no-drag"
          disabled={importing !== null || needsFolder || undoing}
          aria-busy={importing !== null}
          aria-haspopup="dialog"
          onClick={() => setImportOpen(true)}
        >
          <Download size={17} aria-hidden />
          {importing ? '가져오는 중…' : '가져오기'}
        </button>
      </header>

      <div className="library-content">
        {importing && !importOpen && <p role="status" className="sr-only">논문을 가져오는 중입니다.</p>}
        {importFeedback && !importOpen && (
          <section className="library-feedback" aria-label="가져오기 결과">
            <div className="library-feedback-heading">
              <p role="status">{importFeedback.note || '논문을 가져오지 못했습니다'}</p>
              <button type="button" className="library-quiet library-icon" aria-label="가져오기 결과 닫기" title="가져오기 결과 닫기" disabled={undoing}
                onClick={() => setImportFeedback(null)}>
                <X size={14} aria-hidden />
              </button>
            </div>
            <div className="library-feedback-details">
              {!!importFeedback.additions?.length && (
                <ul aria-label="내 폴더에 추가한 기존 논문">
                  {importFeedback.additions.map(({ title, folder, undoToken }) => (
                    <li key={undoToken}>
                      <strong>{title}</strong>
                      <span>내 폴더에 추가: {folder.name}</span>
                    </li>
                  ))}
                </ul>
              )}
              <ImportErrors failures={importFeedback.failures} />
            </div>
            <div className="library-feedback-actions">
              {importFeedback.kind === 'pdf' && (
                <PdfImportActions failures={importFeedback.failures} destinationName={importFeedback.context.destinationName} disabled={!!importing || undoing} canChoose={!needsFolder}
                  onChoose={pickPdfs} onRetry={retryPdfFiles} />
              )}
              {!!importFeedback.additions?.length && (
                <button type="button" className="library-quiet library-outline" onClick={() => void undoAdditions()} disabled={undoing}>
                  {undoing ? '취소 중…' : '폴더 추가 실행 취소'}
                </button>
              )}
              {importFeedback.linkPaperId && <Link href={readHref(importFeedback.linkPaperId)} className="library-quiet">원문 읽기</Link>}
            </div>
          </section>
        )}
        <section className="library-list" id="library-paper-list" aria-label="논문 목록">
          <div>
            <div className="library-search" role="search" aria-label="현재 논문 목록">
              <label htmlFor="library-search">논문 검색</label>
              <div className="library-search-field">
                <Search size={16} aria-hidden />
                <input
                  ref={searchRef}
                  id="library-search"
                  type="search"
                  className={inputCls}
                  placeholder="현재 목록에서 찾기"
                  aria-describedby="library-search-hint"
                  value={q}
                  onChange={(event) => {
                    const q = event.target.value;
                    setView((previous) => ({ ...previous, q }));
                  }}
                />
                {q && (
                  <button className="library-quiet library-icon" aria-label="검색 지우기" title="검색 지우기" onClick={clearSearch}>
                    <X size={14} aria-hidden />
                  </button>
                )}
              </div>
              <p id="library-search-hint">제목 · 저자 · 본문 · 하이라이트 · 메모</p>
            </div>
            {listReady && query && list && (
              <LibrarySearchScope visible={visible.length} total={list.length} onWiden={widenSearch} />
            )}
          </div>
          <div className="library-list-scroll" ref={listRef}>

            {loadError && (
              <div role="alert" className="library-error library-state">
                <h2>라이브러리를 {data ? '새로고침하지' : '불러오지'} 못했습니다</h2>
                <p>{loadError}</p>
                <button
                  className="library-quiet library-outline"
                  disabled={retrying}
                  onClick={async () => {
                    setRetrying(true);
                    await reload();
                    setRetrying(false);
                  }}
                >
                  {retrying ? '다시 불러오는 중…' : '다시 시도'}
                </button>
              </div>
            )}
            {!data ? (
              !loadError && <p role="status" className="library-state">라이브러리를 불러오는 중…</p>
            ) : needsFolder ? (
              <div className="library-state">
                <h2>이 폴더를 찾을 수 없습니다</h2>
                <button className="library-quiet library-outline" onClick={() => { chooseCollection('all'); headingRef.current?.focus(); }}>전체 논문 보기</button>
              </div>
            ) : searching ? (
              <p role="status" className="library-state">검색 중…</p>
            ) : searchError ? (
              <div role="alert" className="library-error library-state">
                <h2>검색하지 못했습니다</h2>
                <p>{searchError}</p>
                <button className="library-quiet library-outline" onClick={() => { setSearchResult(null); void loadSearch(query); }}>다시 검색</button>
              </div>
            ) : !sortedAll.length && !loadError ? (
              <div className="library-state">
                <h2>아직 라이브러리에 논문이 없습니다</h2>
                <p>위에서 가져오거나 PDF를 이 창에 끌어다 놓으세요.</p>
              </div>
            ) : !visible.length && !loadError ? (
              <div className="library-state">
                <h2>{query ? outsideMatches ? '현재 보기에는 검색 결과가 없습니다' : '검색 결과가 없습니다' : hasFilters ? '필터에 맞는 논문이 없습니다' : '이 폴더에 논문이 없습니다'}</h2>
                {query && <p>“{query}”에 맞는 논문을 {outsideMatches ? '현재 보기에서' : '검색 범위에서'} 찾지 못했습니다.</p>}
                {hasFilters && <button className="library-quiet" onClick={clearFilters}>필터 해제</button>}
              </div>
            ) : visible.length > 0 ? (
              <ul className="library-rows">
                {visible.map((paper) => (
                  <PaperRow
                    key={paper.id}
                    p={paper}
                    active={paper.id === activeId}
                    expanded={compact ? undefined : expanded && paper.id === activeId}
                    onActivate={() => activatePaper(paper.id)}
                    selected={selectionMode ? selected.has(paper.id) : undefined}
                    onSelect={() => setSelected((previous) => {
                      const next = new Set(previous);
                      if (next.has(paper.id)) next.delete(paper.id);
                      else next.add(paper.id);
                      return next;
                    })}
                    onChanged={reload}
                    actions={actions}
                  />
                ))}
              </ul>
            ) : null}
          </div>
          <div className="library-list-footer">
            {selectionMode && (
              <div className="library-selection" role="group" aria-label="선택한 논문">
                <div className="library-selection-count">
                  <span role="status">선택 {selected.size}편{selected.size > 0 && (searching ? ' · 목록 밖 계산 중…'
                    : searchError ? ' · 목록 밖 확인 불가' : hiddenCount > 0 ? ` · 목록 밖 ${hiddenCount}편` : '')}</span>
                  {canSelect && (
                    <label className="library-check">
                      <input
                        type="checkbox"
                        checked={matchingCount === visible.length}
                        ref={(node) => { if (node) node.indeterminate = matchingCount > 0 && matchingCount < visible.length; }}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          setSelected((previous) => {
                            const next = new Set(previous);
                            for (const paper of visible) {
                              if (checked) next.add(paper.id);
                              else next.delete(paper.id);
                            }
                            return next;
                          });
                        }}
                      />
                      현재 목록 전체 선택
                    </label>
                  )}
                </div>
                <div className="library-selection-actions">
                  <button className="library-quiet" disabled={!canCompare} aria-describedby={!canCompare ? 'library-selection-hint' : undefined}
                    onClick={() => setComparisonIds([...selected])}>비교</button>
                  <button className="library-quiet" disabled={!selected.size} onClick={() => manageIds(selected)}>폴더 관리</button>
                  <button className="library-quiet" disabled={!selected.size} onClick={() => setExportOpen(true)}>목록 파일로 내보내기</button>
                  <button ref={selectionRef} className="library-quiet" onClick={() => {
                    setSelectionMode(false);
                    setSelected(new Set());
                    requestAnimationFrame(() => startSelectionRef.current?.focus({ preventScroll: true }));
                  }}>선택 끝내기</button>
                </div>
                {!canCompare && <p id="library-selection-hint">비교하려면 논문을 2~4편 선택하세요.</p>}
              </div>
            )}
            {hasFilters && (
              <div className="library-filters" role="group" aria-label="적용된 필터">
                {filter !== 'all' && (
                  <FilterChip label={filter === 'unconfirmed' ? '분야 확인 필요' : FIELD_LABELS[filter]} onRemove={() => {
                    setView((previous) => ({ ...previous, filter: 'all' }));
                    filterRef.current?.focus();
                  }} />
                )}
                {reading !== 'all' && (
                  <FilterChip label={readingLabel(reading)} onRemove={() => {
                    setView((previous) => ({ ...previous, reading: 'all' }));
                    filterRef.current?.focus();
                  }} />
                )}
              </div>
            )}
            <div className="library-list-toolbar">
              <p role="status" className="library-count">
                {data && !needsFolder && (listReady && query ? `${folderTotal}편 중 검색 결과 ${visible.length}편`
                  : listReady && hasFilters ? `${folderTotal}편 중 ${visible.length}편` : `${folderTotal}편`)}
              </p>
              <details name="library-tools" className="library-tools" onKeyDown={collapseOnEscape}>
                <summary ref={filterRef} className="library-quiet library-icon" data-filtered={hasFilters || undefined} aria-label="필터 및 정렬" title="필터 및 정렬">
                  <ListFilter size={16} aria-hidden />
                </summary>
                <div className="library-tool-options">
                  {!fieldFolder && <label>
                    분야
                    <select
                      aria-label="분야 필터"
                      className={inputCls}
                      value={filter}
                      onChange={(event) => {
                        const value = event.target.value;
                        if (value === 'all' || value === 'unconfirmed' || isFieldId(value)) {
                          setView((previous) => ({ ...previous, filter: value }));
                        }
                      }}
                    >
                      <option value="all">모든 분야</option>
                      <option value="unconfirmed">분야 확인 필요</option>
                      {FIELDS.map((field) => <option key={field} value={field}>{FIELD_LABELS[field]}</option>)}
                    </select>
                  </label>}
                  <label>
                    읽기 상태
                    <select
                      aria-label="읽기 상태 필터"
                      className={inputCls}
                      value={reading}
                      onChange={(event) => {
                        const reading = event.target.value as ReadingFilter;
                        setView((previous) => ({ ...previous, reading }));
                      }}
                    >
                      <option value="all">모든 읽기 상태</option>
                      <option value="starred">별표</option>
                      {Object.entries(READ_STATUSES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                  </label>
                  <label>
                    정렬
                    <select
                      aria-label="논문 정렬"
                      className={inputCls}
                      value={sort}
                      onChange={(event) => {
                        const value = event.target.value;
                        if (!isSort(value)) return;
                        setSort(value);
                        localStorage.setItem(SORT_KEY, value);
                      }}
                    >
                      {SORTS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                    </select>
                  </label>
                </div>
              </details>
              <details name="library-tools" className="library-tools" onKeyDown={collapseOnEscape}>
                <summary className="library-quiet library-icon" aria-label="라이브러리 관리" title="라이브러리 관리">
                  <Ellipsis size={17} aria-hidden />
                </summary>
                <div className="library-tool-options">
                  <button className="library-quiet" onClick={(event) => {
                    closeDisclosure(event);
                    setComparisonIds([]);
                  }}>비교 기록</button>
                  <button className="library-quiet" onClick={(event) => {
                    closeDisclosure(event);
                    setFolderEditor('new');
                  }}>새 폴더 만들기</button>
                  {currentFolder && (
                    <>
                      <button className="library-quiet" onClick={(event) => {
                        closeDisclosure(event);
                        setFolderEditor(currentFolder);
                      }}>폴더 이름 변경</button>
                      <button className="library-quiet" onClick={(event) => {
                        closeDisclosure(event);
                        void deleteFolder();
                      }}>폴더 삭제</button>
                    </>
                  )}
                </div>
              </details>
            </div>
            {!selectionMode && (
              <div className="library-list-actions" role="group" aria-label="목록 작업">
                <button ref={startSelectionRef} className="library-quiet library-outline" disabled={!canSelect} onClick={() => {
                  setDisclosure('auto');
                  setSelectionMode(true);
                  requestAnimationFrame(() => selectionRef.current?.focus({ preventScroll: true }));
                }}>논문 여러 편 선택</button>
                <button className="library-quiet" aria-haspopup="dialog" disabled={!sortedAll.length} onClick={() => setExportOpen(true)}>
                  <Download size={15} aria-hidden />목록 파일로 내보내기
                </button>
              </div>
            )}
          </div>
        </section>
        <div className="library-reading-pane">
          <button ref={backToListRef} className="library-quiet library-preview-back" aria-controls="library-paper-list" onClick={backToList}>
            <ArrowLeft size={17} aria-hidden />논문 목록으로
          </button>
          {showCompactPreview && active && <PaperStar key={`star-${activeId}`} paper={active} onChanged={reload} />}
          {showCompactPreview && actions}
          {active ? <LibraryReader key={active.id} paper={active} onChanged={reload} /> : (
            <div className="library-reader-empty">
              <FileText size={26} strokeWidth={1.35} aria-hidden />
              <p>목록에서 읽을 논문을 선택하세요.</p>
            </div>
          )}
        </div>
      </div>

      {editingPaper && <MetadataDialog paper={editingPaper} onSaved={() => void reload()} onClose={() => setEditingPaper(null)} />}
      {!importOpen && pdfPicker}
      {importOpen && (
        <Dialog title="논문 가져오기" onClose={() => setImportOpen(false)} dismissible={!importing}>
          <form className="library-import" aria-busy={importing !== null} onSubmit={(event) => {
            event.preventDefault();
            if (input.trim()) void doImport(input.trim());
          }}>
            <p className="library-import-destination">
              <strong>{destinationName}</strong>
              <span>{destination ? '다른 폴더 소속은 유지됩니다. 기존 논문의 폴더 추가는 실행 취소할 수 있습니다.' : '새 논문은 분야에 따라 자동 정리합니다.'}</span>
            </p>
            <Field label="가져올 논문의 분야">
              <select className={inputCls} value={importField} disabled={!!importing} onChange={(event) => {
                const value = event.target.value;
                const field = isFieldId(value) ? value : 'auto';
                setImportField(field);
                localStorage.setItem('pr.importField', field);
              }}>
                <option value="auto">나중에 선택</option>
                {FIELDS.map((field) => <option key={field} value={field}>{FIELD_LABELS[field]}</option>)}
              </select>
            </Field>
            <button type="button" className={btnCls} disabled={!!importing} onClick={pickPdfs}>
              <FileUp size={15} aria-hidden /> {importing === 'pdf' ? 'PDF 가져오는 중…' : importFeedback?.kind === 'pdf' && importFeedback.failures.length ? '다른 PDF 선택' : 'PDF 파일 선택'}
            </button>
            {pdfPicker}
            <Field label="DOI, arXiv 또는 OpenAlex">
              <input className={inputCls} placeholder="링크 또는 식별자" autoComplete="off" value={input} readOnly={!!importing}
                aria-describedby={importFeedback?.kind === 'link' && importFeedback.failures.length ? 'library-import-errors' : undefined}
                onChange={(event) => {
                  setInput(event.target.value);
                  if (importFeedback?.kind === 'link' && !importFeedback.note) setImportFeedback(null);
                }} />
            </Field>
            <button className={primaryBtnCls} disabled={!input.trim() || !!importing}>
              {importing === 'link' ? '링크 확인 중…' : '링크로 가져오기'}
            </button>
            {importing && <p role="status" className="sr-only">논문을 가져오는 중입니다.</p>}
            {importFeedback && <ImportErrors id="library-import-errors" failures={importFeedback.failures} />}
            {importFeedback?.kind === 'pdf' && (
              <div className="library-feedback-actions">
                <PdfImportActions failures={importFeedback.failures} destinationName={importFeedback.context.destinationName} disabled={!!importing} canChoose={false} onChoose={pickPdfs} onRetry={retryPdfFiles} />
              </div>
            )}
            {drop && <DropTarget folder={destinationName} field={importFieldLabel} />}
          </form>
        </Dialog>
      )}
      {exportOpen && <LibraryExportDialog all={sortedAll} visible={listReady ? visible : []} selected={selected} onClose={() => setExportOpen(false)} />}
      {folderEditor && (
        <FolderNameDialog
          folder={folderEditor}
          onClose={() => setFolderEditor(null)}
          onSaved={(saved) => {
            setData((current) => current && {
              ...current,
              folders: current.folders.some((item) => item.id === saved.id)
                ? current.folders.map((item) => item.id === saved.id ? saved : item)
                : [...current.folders, saved],
            });
            if (folderEditor === 'new') openFolder(saved.id);
            setFolderEditor(null);
            void reload();
          }}
        />
      )}
      {managing && (
        <ManageFoldersDialog
          {...managing}
          folders={folders}
          onClose={() => setManaging(null)}
          onSave={async (add, remove) => {
            const paperIds = managing.papers.map(({ id }) => id);
            await api('/api/papers/folder', { method: 'PUT', json: { paperIds, add, remove } });
            setManaging(null);
            void reload();
            if (selectionMode) requestAnimationFrame(() => selectionRef.current?.focus({ preventScroll: true }));
            toast('폴더 소속을 저장했습니다');
          }}
        />
      )}
      {(comparisonIds || resumeId) && (
        <ComparisonDialog
          key={JSON.stringify([resumeId, resumeJobId, resumeAnchor])}
          paperIds={comparisonIds ?? undefined}
          resumeId={resumeId}
          resumeJobId={resumeJobId}
          resumeAnchor={resumeAnchor}
          selectedPapers={comparisonPapers}
          libraryHref={libraryHref}
          onClose={() => {
            setComparisonIds(null);
            if (resumeId || resumeJobId || resumeAnchor) navigate(libraryHref, { replace: true });
          }}
        />
      )}
      {drop && !importOpen && <DropTarget folder={destinationName} field={importFieldLabel} />}
    </div>
  );
}

function FilterChip({ label, onRemove }: { label: string; onRemove(): void }) {
  return (
    <button className="library-quiet library-outline" aria-label={`${label} 필터 해제`} onClick={onRemove}>
      {label} <X size={12} aria-hidden />
    </button>
  );
}

function ImportErrors({ id, failures }: { id?: string; failures: ImportFailure[] }) {
  if (!failures.length) return null;
  return (
    <ul id={id} className="library-error" role="alert">
      {failures.map(({ message }, index) => <li key={index}>{message}</li>)}
    </ul>
  );
}

export function PdfImportActions({ failures, destinationName, disabled, canChoose, onChoose, onRetry }: {
  failures: ImportFailure[];
  destinationName: string;
  disabled: boolean;
  canChoose: boolean;
  onChoose(): void;
  onRetry(files: File[]): void;
}) {
  const retryable = failures.some(({ file }) => file);
  return <>
    {canChoose && failures.length > 0 && (
      <button type="button" className="library-quiet library-outline" onClick={onChoose} disabled={disabled}>다른 PDF 선택</button>
    )}
    {retryable && <small>다시 시도 시 {destinationName}</small>}
    {retryable && (
      <button type="button" className="library-quiet library-outline"
        onClick={() => onRetry(failures.flatMap(({ file }) => file ? [file] : []))} disabled={disabled}>실패한 PDF 다시 시도</button>
    )}
  </>;
}

export function LibrarySearchScope({ visible, total, onWiden }: { visible: number; total: number; onWiden(): void }) {
  if (total <= visible) return null;
  return (
    <div className="library-search-widen">
      <p role="status">현재 보기 {visible}편 · 범위 밖 {total - visible}편</p>
      <button type="button" className="library-quiet library-outline" onClick={onWiden}>전체 논문에서 검색 ({total}편)</button>
    </div>
  );
}

function MarkedExcerpt({ excerpt }: { excerpt: SearchExcerpt }) {
  const { snippet, ranges } = excerpt;
  let end = 0;
  const pieces = ranges.map((range) => {
    const before = end;
    end = range.end;
    return <span key={range.start}>{snippet.slice(before, range.start)}<mark>{snippet.slice(range.start, range.end)}</mark></span>;
  });
  return <>{pieces}{snippet.slice(end)}</>;
}

export function LibrarySearchMatch({ match, paperId }: { match: PaperSearchMatch; paperId?: string }) {
  const content = <>
    {[match, ...(match.related ?? [])].map((excerpt, index) => (
      <span className="library-match-excerpt" key={index}>
        <strong>{SEARCH_SOURCES[excerpt.source]}{index === 0 && match.page ? ` · ${match.page}쪽` : ''}</strong>{' '}
        <MarkedExcerpt excerpt={excerpt} />
      </span>
    ))}
    {match.location && <span className="library-match-location">
      {match.location === 'dispersed' ? '검색어가 여러 위치에 있어 한 곳으로 이동할 수 없습니다.' : '검색 결과를 한 위치에서 확인할 수 없습니다.'}
    </span>}
  </>;
  if (!paperId) return <span className="library-match">{content}</span>;
  if (!match.location && match.highlightId) {
    return <Link className="library-match library-match-link" href={`${readHref(paperId)}#highlight-${encodeURIComponent(match.highlightId)}`}>{content}</Link>;
  }
  if (!match.location && match.page && match.blockIdx !== undefined) {
    const quote = match.quote ? `~${encodeURIComponent(match.quote)}` : '';
    return <Link className="library-match library-match-link" href={`${readHref(paperId)}&sourceBlock=${match.blockIdx}#p-${match.page}${quote}`}>{content}</Link>;
  }
  return <p className="library-match">{content}</p>;
}

function DropTarget({ folder, field }: { folder: string; field: string }) {
  return (
    <div className="library-drop" aria-hidden>
      <div>
        <FileUp size={22} />
        <span><strong>여기에 PDF를 놓아 가져오기</strong><small>{folder} · 분야: {field}</small></span>
      </div>
    </div>
  );
}

function FolderNameDialog({
  folder,
  onClose,
  onSaved,
}: {
  folder: FolderDto | 'new';
  onClose(): void;
  onSaved(folder: FolderDto): void;
}) {
  const [name, setName] = useState(folder === 'new' ? '' : folder.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (saving || !name.trim()) return;
    setSaving(true);
    setError('');
    try {
      const saved = await api<FolderDto>(folder === 'new' ? '/api/folders' : `/api/folders/${folder.id}`, {
        method: folder === 'new' ? 'POST' : 'PUT',
        json: { name },
      });
      onSaved(saved);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog title={folder === 'new' ? '새 폴더 만들기' : '폴더 이름 변경'} onClose={onClose} dismissible={!saving}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="space-y-4"
      >
        <Field label="폴더 이름">
          <input
            data-dialog-autofocus
            className={inputCls}
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            placeholder="예: 세포 배양"
          />
        </Field>
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={btnCls} disabled={saving} onClick={onClose}>
            취소
          </button>
          <button className={primaryBtnCls} disabled={saving || !name.trim()}>
            {saving ? '저장 중…' : '저장'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function FolderItem({ icon: Icon, name, current, count, onSelect }: {
  icon: typeof Folder;
  name: string;
  current: boolean;
  count?: number;
  onSelect(): void;
}) {
  return (
    <button className="library-folder-item" aria-current={current ? 'page' : undefined} onClick={onSelect}>
      <Icon size={17} aria-hidden />
      <span>{name}</span>
      {count !== undefined && <small aria-label={`${count}편`}>{count}</small>}
    </button>
  );
}

function ManageFoldersDialog({ papers, folders, hiddenCount, onClose, onSave }: {
  papers: PaperDto[];
  folders: FolderDto[];
  hiddenCount: number;
  onClose(): void;
  onSave(add: string[], remove: string[]): Promise<void>;
}) {
  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const paper of papers) {
      for (const id of paper.folderIds) result.set(id, (result.get(id) ?? 0) + 1);
    }
    return result;
  }, [papers]);
  const [changes, setChanges] = useState(() => new Map<string, boolean>());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (!changes.size || saving) return;
    setSaving(true);
    setError('');
    const add: string[] = [];
    const remove: string[] = [];
    for (const [id, checked] of changes) (checked ? add : remove).push(id);
    try {
      await onSave(add, remove);
    } catch (failure) {
      setError((failure as Error).message);
      setSaving(false);
    }
  };
  return (
    <Dialog title="폴더 관리" onClose={onClose} dismissible={!saving} footer={(close) => <>
      <button className={btnCls} disabled={saving} onClick={close}>{folders.length ? '취소' : '닫기'}</button>
      {!!folders.length && <button className={primaryBtnCls} disabled={!changes.size || saving} onClick={() => void save()}>{saving ? '저장 중…' : '저장'}</button>}
    </>}>
      {!folders.length ? <p>내 폴더에서 새 폴더를 먼저 만드세요.</p> : <>
        <p className="mb-3 text-fg-muted">논문 {papers.length}편{hiddenCount > 0 && ` · 현재 목록 밖 논문 ${hiddenCount}편 포함`}</p>
        {folders.map(({ id, name }, index) => {
          const count = counts.get(id) ?? 0;
          const all = count === papers.length;
          const mixed = count > 0 && !all;
          const changed = changes.get(id);
          return <label key={id} className="flex min-h-9 items-center gap-2 break-all">
            <input type="checkbox" disabled={saving} data-dialog-autofocus={!index || undefined}
              checked={changed ?? all}
              ref={(node) => { if (node) node.indeterminate = mixed && changed === undefined; }}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                const next = new Map(changes);
                if (!mixed && checked === all) next.delete(id);
                else next.set(id, checked);
                setChanges(next);
              }} />
            {name}
            {mixed && changed === undefined && <small className="text-fg-muted">일부 선택</small>}
          </label>;
        })}
      </>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </Dialog>
  );
}

function progressLabel(paper: PaperDto) {
  if (!paper.hasPdf) {
    const status = paper.importJob?.status;
    return status === 'queued' ? 'PDF 가져오기 대기 중' : status === 'running' ? 'PDF 가져오는 중' : status === 'error' ? 'PDF 가져오기 실패' : 'PDF 없음';
  }
  const { done, total } = paper.status.translation;
  if (!done || !total) return '번역 전';
  if (done >= total) return '번역 완료';
  return `번역 ${Math.floor((done / total) * 100)}%`;
}

function usePaperOrganization(paper: PaperDto, onChanged: () => Promise<void>) {
  const [updating, setUpdating] = useState(false);
  const toast = useToast();
  const updateOrganization = async (patch: { starred?: boolean; readStatus?: PaperDto['readStatus'] }) => {
    setUpdating(true);
    try {
      await api(`/api/papers/${paper.id}`, { method: 'PATCH', json: patch });
      await onChanged();
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
    } finally {
      setUpdating(false);
    }
  };
  return { updating, updateOrganization };
}

function PaperStar({ paper, onChanged }: { paper: PaperDto; onChanged(): Promise<void> }) {
  const { updating, updateOrganization } = usePaperOrganization(paper, onChanged);
  return (
    <button
      aria-label={`${paper.title} 별표`}
      aria-pressed={paper.starred}
      title={paper.starred ? '별표 해제' : '별표 추가'}
      disabled={updating}
      className="library-quiet library-icon library-star"
      onClick={() => void updateOrganization({ starred: !paper.starred })}
    >
      <Star size={16} fill={paper.starred ? 'currentColor' : 'none'} aria-hidden />
    </button>
  );
}

function PaperActions({ paper, onChanged, onEdit, onManage, onDelete }: {
  paper: PaperDto;
  onChanged(): Promise<void>;
  onEdit(): void;
  onManage(): void;
  onDelete(): void;
}) {
  const { updating, updateOrganization } = usePaperOrganization(paper, onChanged);
  return (
    <div id="library-paper-actions" className="library-row-options">
      <p className="library-row-detail">
        <span className="library-row-field">{fieldLabel(paper)} · </span>{progressLabel(paper)}
        {paper.status.analysis ? ' · 분석' : ''}{paper.status.mindmap ? ' · 마인드맵' : ''}
        {paper.lastOpenedAt ? ` · 최근 열람 ${openedLabel(paper.lastOpenedAt)}` : ' · 열어 본 적 없음'}
      </p>
      <div className="library-row-reading">
        <Link href={readHref(paper.id)} className="library-quiet"><BookOpen size={15} aria-hidden />원문 읽기</Link>
        <label className="library-read-status">
          읽기 상태
          <select
            className={inputCls}
            value={paper.readStatus}
            disabled={updating}
            onChange={(event) => void updateOrganization({ readStatus: event.target.value as PaperDto['readStatus'] })}
          >
            {Object.entries(READ_STATUSES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
      </div>
      <div className="library-row-manage">
        <button className="library-quiet" onClick={onManage}><Folder size={14} aria-hidden />폴더 관리</button>
        <button className="library-quiet" onClick={onEdit}><Pencil size={14} aria-hidden />정보 수정</button>
        <button className="library-quiet library-remove" onClick={onDelete}><Trash2 size={14} aria-hidden />삭제</button>
      </div>
    </div>
  );
}

function PaperRow({ p, active, expanded, onActivate, selected, onSelect, onChanged, actions }: {
  p: PaperDto;
  active: boolean;
  expanded?: boolean;
  onActivate(): void;
  selected?: boolean;
  onSelect(): void;
  onChanged(): Promise<void>;
  actions: React.ReactNode;
}) {
  const toast = useToast();
  const running = isJobRunning(p);
  const meta = [authorShort(p), p.year, p.journal].filter(Boolean).join(' · ');
  const match = p.searchMatch;
  const rowText = (
    <span className="library-row-text">
      <span className="library-paper-title">{p.title}</span>
      <span className="library-paper-meta">
        <span className="library-paper-byline" data-field={!meta || undefined}>{meta || fieldLabel(p)}</span>
        {!expanded && <span>{READ_STATUSES[p.readStatus]}</span>}
      </span>
    </span>
  );
  if (selected !== undefined) {
    return (
      <li className="library-row" data-selected={selected || undefined}>
        <label className="library-row-select" title={p.title}>
          <span className="library-row-main">
            <input className="library-row-checkbox" type="checkbox" aria-label={`${p.title} 선택`} checked={selected} onChange={onSelect} />
            {rowText}
          </span>
          {match && <LibrarySearchMatch match={match} />}
        </label>
      </li>
    );
  }

  return (
    <li className="library-row" data-active={active || undefined}>
      <button
        className="library-row-main"
        aria-current={active || undefined}
        aria-expanded={expanded}
        aria-controls={expanded ? 'library-paper-actions' : undefined}
        aria-label={p.title}
        title={p.title}
        onClick={onActivate}
      >
        <ChevronRight className="library-row-chevron" size={18} strokeWidth={2.5} aria-hidden />
        {rowText}
      </button>
      {match && <LibrarySearchMatch match={match} paperId={p.id} />}
      <PaperStar paper={p} onChanged={onChanged} />
      {expanded && actions}
      {p.job && (running || p.job.status === 'error' || (!p.hasPdf && p.job.message)) && (
        <div className="library-row-job">
          {running ? (
            <JobBar
              job={p.job}
              onCancel={() =>
                void api(`/api/jobs/${p.job!.id}/cancel`, { method: 'POST' }).catch((error: Error) => toast(error.message, { tone: 'error' }))
              }
            />
          ) : <p className={p.job.status === 'error' ? 'library-error' : ''}>{p.job.status === 'error' ? p.job.error || '가져오기 실패' : p.job.message}</p>}
        </div>
      )}
    </li>
  );
}

function LibraryExportDialog({
  all,
  visible,
  selected,
  onClose,
}: {
  all: PaperDto[];
  visible: PaperDto[];
  selected: Set<string>;
  onClose(): void;
}) {
  const [scope, setScope] = useState<'all' | 'visible' | 'selected'>(() => selected.size ? 'selected' : 'visible');
  const [format, setFormat] = useState<'xlsx' | 'md' | 'bib' | 'ris'>('xlsx');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const selectedPapers = all.filter((p) => selected.has(p.id));
  const chosen = scope === 'all' ? all : scope === 'visible' ? visible : selectedPapers;
  const download = async () => {
    if (!chosen.length || saving) return;
    setSaving(true);
    setError('');
    try {
      // Desktop's onBeforeSendHeaders supplies the same auth as api(); no token enters renderer state.
      const response = await fetch('/api/library/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format, ids: chosen.map((p) => p.id) }),
      });
      if (!response.ok) {
        let message = `내보내기 실패 (${response.status})`;
        try {
          const body = (await response.json()) as { error?: string };
          if (body.error) message = body.error;
        } catch {
          /* Keep the HTTP error when the response isn't JSON. */
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      if (!blob.size) throw new Error('내보낸 파일이 비어 있습니다');
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
      anchor.download = encoded ? decodeURIComponent(encoded) : `논문-목록.${format}`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      title="목록 파일로 내보내기"
      onClose={onClose}
      dismissible={!saving}
      footer={(close) => (
        <>
          <button className={btnCls} disabled={saving} onClick={close}>
            취소
          </button>
          <button className={primaryBtnCls} disabled={saving || !chosen.length} onClick={() => void download()}>
            {saving ? '내보내는 중…' : `${chosen.length}편 다운로드`}
          </button>
        </>
      )}
    >
      <Field label="내보낼 범위" hint="현재 정렬 순서로 목록을 저장합니다. PDF 원문은 포함하지 않습니다.">
        <select
          aria-label="내보낼 범위"
          className={inputCls}
          value={scope}
          disabled={saving}
          onChange={(e) => setScope(e.target.value as typeof scope)}
        >
          <option value="all">라이브러리 전체 ({all.length}편)</option>
          <option value="visible">현재 목록 (폴더 · 검색 · 필터, {visible.length}편)</option>
          <option value="selected">선택한 논문 (현재 목록 밖 포함, {selectedPapers.length}편)</option>
        </select>
      </Field>
      <Field label="파일 형식">
        <select
          aria-label="내보낼 파일 형식"
          className={inputCls}
          value={format}
          disabled={saving}
          onChange={(e) => setFormat(e.target.value as typeof format)}
        >
          <option value="xlsx">Excel (.xlsx)</option>
          <option value="md">Markdown 표 (.md)</option>
          <option value="bib">BibTeX (.bib)</option>
          <option value="ris">RIS (.ris)</option>
        </select>
      </Field>
      <p className="text-[13px] text-fg-muted">
        {format === 'bib' || format === 'ris'
          ? '저장된 서지정보로 인용 파일을 만듭니다. 없는 정보는 생략합니다. Zotero 등의 가져오기 기능에서 열 수 있으며 직접 동기화는 아닙니다.'
          : '제목·저자·연도·학술지·DOI·분야·추가일·최근 열람일·PDF·번역·분석 상태를 내보냅니다. 최근 열람은 읽기 완료를 뜻하지 않습니다.'}{' '}
        AI를 사용하지 않습니다.
      </p>
      {!chosen.length && <p className="text-[13px] text-fg-muted">내보낼 논문이 없습니다. 범위를 바꾸거나 논문을 선택하세요.</p>}
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
    </Dialog>
  );
}
