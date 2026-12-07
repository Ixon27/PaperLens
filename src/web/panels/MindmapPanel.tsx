import { AiUsageNotice } from '../components/AiUsageNotice';
import dagre from '@dagrejs/dagre';
import {
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type OnNodeDrag,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { smallBtnCls } from '../components/Dialog';
import { isCancelled, JobBar } from '../components/JobBar';
import { PageChip } from '../components/Markdown';
import { ModelBadge } from '../components/ModelBadge';
import { useToast } from '../components/Toast';
import { createDebouncedWrite } from '../state/debouncedWrite';
import { usePaperEdits } from '../state/paperLeave';
import { usePaper } from '../state/paper';
import { useJob } from '../state/useJob';
import { useViewer } from '../state/viewer';
import type { ArtifactDto } from '../types';
import { JobLookupFeedback, ResultLoadFeedback } from './ResultFeedback';
import { useGraphFullscreen } from './useGraphFullscreen';
import { useResultData } from './useResultData';

type MindKind = 'background' | 'question' | 'method' | 'finding' | 'limitation' | 'concept';

interface MindNode {
  label: string;
  kind?: MindKind;
  bullets?: string[];
  pages?: number[];
  children?: MindNode[];
}

type Positions = Record<string, { x: number; y: number }>;

interface MindmapContent {
  root: MindNode;
  positions: Positions;
}

type MindData = { label: string; kind: MindKind | null; bullets: string[]; pages: number[]; isRoot: boolean; side: 'left' | 'right' };
type MindFlowNode = Node<MindData, 'mind'>;

const NODE_W = 260;
// Each text block is capped at three lines; reserve a full row for each page chip.
const nodeHeight = (data: MindData) => 76 + 60 * data.bullets.length + 28 * data.pages.length;
const CloseFullscreen = createContext<() => void>(() => {});
const SelectedNode = createContext<string | null>(null);

const KIND_BORDER: Record<MindKind, string> = {
  background: 'border-l-slate-400',
  question: 'border-l-violet-500',
  method: 'border-l-sky-500',
  finding: 'border-l-emerald-500',
  limitation: 'border-l-amber-500',
  concept: 'border-l-rose-500',
};

/** Flatten the tree into path-id nodes (`0`, `0.2`, `0.2.1`) and parent→child edges. */
function flatten(root: MindNode): { nodes: MindFlowNode[]; edges: Edge[] } {
  const nodes: MindFlowNode[] = [];
  const edges: Edge[] = [];
  const walk = (n: MindNode, id: string, parent: string | null, side: 'left' | 'right') => {
    nodes.push({
      id,
      type: 'mind',
      position: { x: 0, y: 0 },
      ariaLabel: n.label,
      data: { label: n.label, kind: n.kind ?? null, bullets: n.bullets ?? [], pages: n.pages ?? [], isRoot: parent === null, side },
    });
    if (parent !== null) edges.push({ id: `${parent}->${id}`, source: parent, target: id, sourceHandle: side, type: 'smoothstep' });
    n.children?.forEach((c, i) => walk(c, `${id}.${i}`, id, parent === null && i % 2 ? 'left' : side));
  };
  walk(root, '0', null, 'right');
  return { nodes, edges };
}

/** Lay out each branch on its own side of the root; stored positions always win. */
function layout(nodes: MindFlowNode[], edges: Edge[], positions: Positions): MindFlowNode[] {
  const root = nodes[0];
  const computed = new Map<string, { x: number; y: number }>();
  computed.set(root.id, { x: 0, y: 0 });
  for (const side of ['left', 'right'] as const) {
    const branch = nodes.filter((n) => n.id === root.id || n.data.side === side);
    const ids = new Set(branch.map((n) => n.id));
    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: side === 'left' ? 'RL' : 'LR', nodesep: 30, ranksep: 90 });
    g.setDefaultEdgeLabel(() => ({}));
    for (const n of branch) g.setNode(n.id, { width: NODE_W, height: nodeHeight(n.data) });
    for (const e of edges) if (ids.has(e.source) && ids.has(e.target)) g.setEdge(e.source, e.target);
    dagre.layout(g);
    const origin = g.node(root.id) as { x: number; y: number };
    for (const n of branch) {
      if (n.id === root.id) continue;
      const p = g.node(n.id) as { x: number; y: number };
      computed.set(n.id, { x: p.x - origin.x, y: p.y - origin.y + (nodeHeight(root.data) - nodeHeight(n.data)) / 2 });
    }
  }
  // Partial saved layouts can coexist with new nodes without moving saved nodes.
  const occupied = nodes.filter((n) => positions[n.id]).map((n) => ({ ...positions[n.id], height: nodeHeight(n.data) }));
  return nodes.map((n) => {
    if (positions[n.id]) return { ...n, position: positions[n.id] };
    const p = { ...computed.get(n.id)! };
    const height = nodeHeight(n.data);
    while (true) {
      const collision = occupied.find((o) => p.x < o.x + NODE_W + 24 && p.x + NODE_W + 24 > o.x && p.y < o.y + o.height + 24 && p.y + height + 24 > o.y);
      if (!collision) break;
      p.y = collision.y + collision.height + 24;
    }
    occupied.push({ ...p, height });
    return { ...n, position: p };
  });
}

function MindCard({ id, data }: NodeProps<MindFlowNode>) {
  const { jumpToPage } = useViewer();
  const closeFullscreen = useContext(CloseFullscreen);
  const selected = useContext(SelectedNode) === id;
  const border = data.kind ? KIND_BORDER[data.kind] : data.isRoot ? 'border-l-fg' : 'border-l-line-strong';
  return (
    <div className={`rounded-md border border-line border-l-4 bg-surface px-2.5 py-1.5 shadow-sm ${border}`} style={{ width: NODE_W }}>
      {!data.isRoot && <Handle type="target" position={data.side === 'left' ? Position.Right : Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-line-strong" />}
      <button type="button" data-mind-node-details aria-label={`${data.label} 상세 보기`} aria-expanded={selected}
        aria-controls={selected ? 'mindmap-node-details' : undefined} className="block w-full rounded-sm text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        <span className={`line-clamp-3 break-words font-bold leading-snug text-fg ${data.isRoot ? 'text-[14px]' : 'text-[13px]'}`}>{data.label}</span>
      </button>
      {data.bullets.length > 0 && (
        <ul className="mt-0.5 list-disc pl-4 text-[11.5px] leading-[20px] text-fg-muted">
          {data.bullets.map((b, i) => (
            <li key={i} title={b} className="line-clamp-3 break-words">{b}</li>
          ))}
        </ul>
      )}
      {data.pages.length > 0 && (
        <div className="nodrag mt-1 flex flex-wrap gap-y-0.5">
          {data.pages.map((p) => (
            <PageChip key={p} page={p} onJump={(page) => { closeFullscreen(); jumpToPage(page); }} />
          ))}
        </div>
      )}
      {(data.isRoot || data.side === 'left') && <Handle id="left" type="source" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-line-strong" />}
      {(data.isRoot || data.side === 'right') && <Handle id="right" type="source" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-line-strong" />}
    </div>
  );
}

const nodeTypes = { mind: MindCard };

export function MindmapPanel() {
  return (
    <ReactFlowProvider>
      <MindmapInner />
    </ReactFlowProvider>
  );
}

function MindmapInner() {
  const { paper, reloadPaper } = usePaper();
  const { tab, pdfMode, setPdfMode, jumpToPage, compact } = useViewer();
  const toast = useToast();
  const edits = usePaperEdits();
  const [positionsWrite] = useState(() => createDebouncedWrite<Positions>(
    (positions) => api(`/api/papers/${paper.id}/artifacts/mindmap/positions`, { method: 'PUT', json: { positions }, keepalive: true }),
    (error) => toast(`마인드맵 배치를 저장하지 못했습니다: ${(error as Error).message}`, { tone: 'error' }),
  ));
  useLayoutEffect(() => edits.registerLayout(positionsWrite), [edits, positionsWrite]);
  const { fitView, getNodes } = useReactFlow<MindFlowNode, Edge>();
  const [nodes, setNodes, onNodesChange] = useNodesState<MindFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [starting, setStarting] = useState(false);
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [showOptions, setShowOptions] = useState(false);
  const [selection, setSelection] = useState<{ id: string; trigger: HTMLElement } | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const { expanded, setExpanded, container, button } = useGraphFullscreen();

  useEffect(() => { setShowOptions(false); }, [paper.id]);
  useEffect(() => { if (tab !== 'mindmap') setExpanded(false); }, [tab, setExpanded]);

  const fitSoon = useCallback(() => {
    setTimeout(() => void fitView({ padding: 0.15 }), 60);
  }, [fitView]);
  useEffect(() => { fitSoon(); }, [expanded, fitSoon]);

  const applyLayout = useCallback((content: MindmapContent | undefined) => {
    if (!content) {
      setNodes([]);
      setEdges([]);
      return;
    }
    const flat = flatten(content.root);
    setNodes(layout(flat.nodes, flat.edges, content.positions));
    setEdges(flat.edges);
    fitSoon();
  }, [setNodes, setEdges, fitSoon]);

  const read = useCallback(async (signal: AbortSignal) => {
    try {
      const a = await api<ArtifactDto<string>>(`/api/papers/${paper.id}/artifacts/mindmap`, { signal });
      return { ...a, content: JSON.parse(a.content) as MindmapContent };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && error.message === '아직 없습니다') return null;
      throw error;
    }
  }, [paper.id]);
  const result = useResultData(read);
  const artifact = result.data;
  useEffect(() => {
    setSelection(null);
    applyLayout(artifact?.content);
  }, [artifact, applyLayout]);
  useLayoutEffect(() => {
    if (selection) detailHeading.current?.focus({ preventScroll: true });
  }, [selection]);

  const job = useJob('mindmap', {
    onFinish(j) {
      if (j.status === 'done') {
        result.reload();
        reloadPaper();
      }
    },
  });

  // The panel stays mounted while hidden: re-fit when it becomes visible or the PDF column toggles.
  useEffect(() => {
    if (tab === 'mindmap' && nodes.length) fitSoon();
  }, [tab, pdfMode]);

  const onNodeDragStop = useCallback<OnNodeDrag<MindFlowNode>>((_event, _node, dragged) => {
    const positions: Positions = {};
    for (const n of getNodes()) positions[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
    // The drag event has the final coordinates even before React commits node changes.
    for (const n of dragged) positions[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
    positionsWrite.schedule(positions);
  }, [getNodes, positionsWrite]);

  const canGenerate = artifact !== undefined && !result.loading && result.error === null && job.loaded && !job.running && !starting;
  const generationFailed = !!generationError || (job.job?.status === 'error' && !isCancelled(job.job));
  const generate = async () => {
    if (!canGenerate) return;
    if (artifact && !confirm('마인드맵을 다시 생성할까요? 지금 배치는 사라집니다.')) return;
    setStarting(true);
    setGenerationError(null);
    try {
      if (positionsWrite.hasWork()) await positionsWrite.flush();
      const { jobId } = await api<{ jobId: string }>(`/api/papers/${paper.id}/mindmap`, { method: 'POST' });
      job.attach(jobId);
    } catch (e) {
      setGenerationError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const autoArrange = () => {
    if (!artifact) return;
    applyLayout({ ...artifact.content, positions: {} });
    void positionsWrite.replace({}).catch((error: unknown) =>
      toast(`마인드맵 배치를 저장하지 못했습니다: ${(error as Error).message}`, { tone: 'error' }),
    );
  };

  const chosen = selection ? nodes.find((node) => node.id === selection.id)?.data : undefined;
  const closeDetails = () => {
    selection?.trigger.focus({ preventScroll: true });
    setSelection(null);
  };
  const jumpToSource = (page: number) => {
    setExpanded(false);
    jumpToPage(page);
  };
  const btn = smallBtnCls;
  const big = pdfMode === 'full-panel';

  return (
    <div ref={container} role={expanded ? 'dialog' : undefined} aria-modal={expanded || undefined} aria-label={expanded ? '마인드맵 전체 화면' : undefined}
      className={expanded ? 'figure-fullscreen no-drag fixed inset-0 z-[100] flex flex-col bg-canvas text-fg' : 'flex h-full flex-col'}>
      <div className="flex shrink-0 flex-col gap-2 border-b border-line px-3 py-2">
        <h2 className="text-[14px] font-semibold text-fg">마인드맵</h2>
        {artifact && <div className="flex flex-wrap items-center gap-1.5">
          <button className={btn} disabled={job.running || starting} onClick={() => void autoArrange()}>
            자동 정렬
          </button>
          {!compact && <button
            className={
              big
                ? 'inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-inverse bg-inverse px-2 text-[12px] text-inverse-fg transition-[transform,background-color,color,border-color,opacity] duration-150 ease-out hover:opacity-90 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50'
                : btn
            }
            onClick={() => setPdfMode(big ? 'split' : 'full-panel')}
          >
            {big ? 'PDF와 함께 보기' : '크게 보기'}
          </button>}
          <button ref={button} className={btn} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
            {expanded ? '닫기 (Esc)' : '전체 화면'}
          </button>
          <button className={btn} aria-expanded={showOptions} aria-controls="mindmap-generation" onClick={() => setShowOptions((open) => !open)}>마인드맵 다시 만들기 옵션</button>
          <span className="ml-auto flex min-w-0 items-center gap-1 truncate text-[11px] text-fg-dim">
            <ModelBadge by={artifact.by} />
            <span className="shrink-0">· {artifact.updatedAt.slice(0, 10)}</span>
          </span>
        </div>}
        <div id="mindmap-generation" hidden={!!artifact && !showOptions} className="space-y-2">
          {artifact !== undefined && (!artifact || showOptions) && <>
            {!artifact && <p className="text-[13px] text-fg-muted">논문의 구조를 한눈에 볼 수 있는 마인드맵을 만듭니다.</p>}
            <AiUsageNotice profile="heavy" requests={1} />
            <button className={btn} disabled={!canGenerate} onClick={() => void generate()}>
              {starting ? '요청 중…' : artifact ? '마인드맵 다시 만들기' : generationFailed ? '다시 생성' : '마인드맵 만들기'}
            </button>
          </>}
        </div>
        {generationError ? <p role="alert" className="text-[13px] text-danger">마인드맵 생성 실패: {generationError}</p>
          : <JobBar job={job.job} onCancel={() => void job.cancel()} label="마인드맵 생성 중…" />}
        <JobLookupFeedback job={job} showLoading={!result.loading && !result.error} />
        <ResultLoadFeedback label="마인드맵" loading={result.loading} error={result.error} reload={result.reload} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {artifact && <>
          <div className="relative min-h-0 flex-1" onKeyDownCapture={(event) => {
            if ((event.key !== 'Enter' && event.key !== ' ') || !(event.target instanceof HTMLElement) || !event.target.matches('.react-flow__node')) return;
            const trigger = event.target.querySelector<HTMLButtonElement>('[data-mind-node-details]');
            if (trigger) {
              event.preventDefault();
              event.stopPropagation();
              trigger.click();
            }
          }}>
            <CloseFullscreen.Provider value={() => setExpanded(false)}>
              <SelectedNode.Provider value={selection?.id ?? null}>
                <ReactFlow
                  colorMode="system"
                  nodes={nodes}
                  edges={edges}
                  nodeTypes={nodeTypes}
                  onNodesChange={onNodesChange}
                  onEdgesChange={onEdgesChange}
                  onNodeDragStop={onNodeDragStop}
                  onNodeClick={(event, node) => {
                    const trigger = event.currentTarget.querySelector<HTMLButtonElement>('[data-mind-node-details]');
                    if (trigger) setSelection({ id: node.id, trigger });
                  }}
                  nodesConnectable={false}
                  nodesDraggable={!job.running && !starting}
                  fitView
                  fitViewOptions={{ padding: 0.15 }}
                  minZoom={0.1}
                  proOptions={{ hideAttribution: true }}
                >
                  <Controls showInteractive={false} />
                  <MiniMap pannable zoomable />
                </ReactFlow>
              </SelectedNode.Provider>
            </CloseFullscreen.Provider>
          </div>
          {chosen && <section id="mindmap-node-details" aria-labelledby="mindmap-node-title"
            className="max-h-[45%] shrink-0 overflow-y-auto border-t border-line bg-surface p-3 text-[13px]"
            onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); closeDetails(); } }}>
            <div className="flex items-start gap-2">
              <h3 id="mindmap-node-title" ref={detailHeading} tabIndex={-1} className="min-w-0 flex-1 break-words font-semibold text-fg">{chosen.label}</h3>
              <button type="button" className={`${smallBtnCls} shrink-0`} onClick={closeDetails}>상세 닫기</button>
            </div>
            {chosen.bullets.length > 0 && <ul className="mt-2 list-disc space-y-1 break-words pl-5 text-fg-muted">
              {chosen.bullets.map((bullet, index) => <li key={index}>{bullet}</li>)}
            </ul>}
            {chosen.pages.length > 0 && <div className="mt-2 flex flex-wrap items-center gap-1 text-fg-muted">
              <span>원문</span>
              {chosen.pages.map((page) => <PageChip key={page} page={page} onJump={jumpToSource} />)}
            </div>}
          </section>}
        </>}
      </div>
    </div>
  );
}
