import { copyFileSync, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Hono } from 'hono';
import { FIELD_LABELS, isFieldId } from '../../shared/fields';
import type { ExportPreview, ExportSuggestion, OverwriteConsent } from '../../shared/obsidian-export';
import { PATHS } from '../config';
import { db, getArtifact, getPaper, parseAuthors, type PaperRow } from '../db';
import { attachmentName, buildNote, citekey, pdfVaultPath, type NoteHighlight } from '../export/obsidian';
import { inspectExportTarget, markdownFiles, PAPERS_FOLDER, prepareNoteWrite, vaultDirectory } from '../export/vault-target';
import { HttpError } from '../http-error';
import { imagePath } from '../images';
import { resolveModel, runLlm, validateModelSpec, type LlmResult } from '../llm';
import { fill, loadPrompt } from '../prompts';
import { getSettings } from '../settings';
import { ADDONS, addonKind } from '../tasks/addons';
import { orderSections } from '../tasks/analysis';

export const exportRoutes = new Hono();

function requireVault(): string {
  const vault = getSettings().vaultPath;
  if (!vault) throw new HttpError(400, '설정에서 Obsidian 볼트 폴더를 선택하세요');
  if (!existsSync(vault) || !statSync(vault).isDirectory()) throw new HttpError(400, 'Obsidian 볼트 폴더를 찾을 수 없습니다');
  return realpathSync(vault);
}

const STOPWORDS: Record<string, true> = Object.fromEntries('a an the of in on for and to with by from via using'.split(' ').map((w) => [w, true]));

function requirePaper(id: string): PaperRow {
  const p = getPaper(id);
  if (!p) throw new HttpError(404, '논문을 찾을 수 없습니다');
  return p;
}

function exportAnalysis(paperId: string): string {
  const analysis = getArtifact(paperId, 'analysis')?.content;
  const parts = [
    analysis ? orderSections([analysis]) : '',
    ...ADDONS.map((id) => getArtifact(paperId, addonKind(id))?.content ?? ''),
  ];
  return parts.filter((part) => part.trim()).join('\n\n');
}

const normalize = (s: string) => s.replace(/[-_]/g, ' ').toLowerCase();

function fallbackSlug(title: string): string {
  return title
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z0-9-]/g, ''))
    .filter((w) => w && STOPWORDS[w.toLowerCase()] !== true)
    .slice(0, 4)
    .join('-');
}

function sanitizeSlug(s: string): string {
  return s
    .replace(/[^A-Za-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
    .replace(/-$/, '');
}

function sanitizeTags(line: string): string[] {
  return line
    .split(',')
    .map((t) =>
      t
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9가-힣-]/g, ''),
    )
    .filter(Boolean)
    .slice(0, 6);
}

exportRoutes.post('/papers/:id/export/preview', (c) => {
  const paper = requirePaper(c.req.param('id'));
  const vault = requireVault();
  const key = citekey({ authors: parseAuthors(paper), year: paper.year });
  const slug = sanitizeSlug(fallbackSlug(paper.title));
  const filename = `${key}${slug ? '-' + slug : ''}.md`;
  const words = new Set(paper.title.toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []);
  const tags = sanitizeTags([...words].filter((word) => STOPWORDS[word] !== true).join(','));
  const target = inspectExportTarget(vault, filename);

  const analysis = exportAnalysis(paper.id);
  const haystack = normalize(analysis + '\n' + paper.title);
  const seen = new Set<string>([basename(filename, '.md')]);
  const candidates: { name: string; needle: string }[] = [];
  for (const notes of [markdownFiles(join(vault, '04_References', 'Notes'), true), markdownFiles(join(vault, ...PAPERS_FOLDER), false)]) {
    for (const file of notes) {
      const name = basename(file).slice(0, -3);
      if (seen.has(name)) continue;
      seen.add(name);
      const needle = normalize(name);
      if (needle.length >= 4 && haystack.includes(needle)) candidates.push({ name, needle });
    }
  }
  candidates.sort((a, b) => b.needle.length - a.needle.length);

  return c.json({
    filename,
    tags,
    target,
    relatedSuggestions: candidates.slice(0, 10).map((x) => x.name),
    hasAnalysis: !!analysis.trim(),
    model: resolveModel('quick'),
  } satisfies ExportPreview);
});

exportRoutes.get('/papers/:id/export/target', (c) => {
  requirePaper(c.req.param('id'));
  return c.json(inspectExportTarget(requireVault(), c.req.query('filename') ?? ''));
});

exportRoutes.post('/papers/:id/export/suggest', async (c) => {
  const paper = requirePaper(c.req.param('id'));
  const body = await c.req.json<{ model?: unknown }>();
  const model = validateModelSpec(body?.model);
  const { SLUG } = loadPrompt('export');
  const prompt = fill(SLUG, { title: paper.title, abstract: paper.abstract?.trim() ?? '' });
  let result: LlmResult;
  try {
    result = await runLlm({ system: '', prompt, profile: 'quick', model, signal: c.req.raw.signal });
  } catch {
    throw new HttpError(502, 'AI 추천을 받지 못했습니다. 모델 설정이나 연결을 확인한 뒤 다시 시도하세요.');
  }
  const lines = result.text.split('\n').map((line) => line.trim()).filter(Boolean);
  const slug = sanitizeSlug(lines[0] ?? '');
  const tags = sanitizeTags(lines[1] ?? '');
  if (!slug || !tags.length) throw new HttpError(502, 'AI 추천 형식을 읽을 수 없습니다. 다시 시도하세요.');
  const key = citekey({ authors: parseAuthors(paper), year: paper.year });
  return c.json({ filename: `${key}-${slug}.md`, tags, by: result.by } satisfies ExportSuggestion);
});

interface HighlightRow {
  id: string;
  type: 'text' | 'area';
  position: string;
  text: string | null;
  image_file: string | null;
  note: string | null;
}

exportRoutes.post('/papers/:id/export', async (c) => {
  const paper = requirePaper(c.req.param('id'));
  const vault = requireVault();
  const body = await c.req.json<{ filename?: string; tags?: string[]; relatedNotes?: string[]; overwriteConsent?: OverwriteConsent }>();
  const filename = typeof body?.filename === 'string' ? body.filename.trim() : '';
  const writeNote = prepareNoteWrite(vault, filename, body?.overwriteConsent);

  const authors = parseAuthors(paper);
  const key = citekey({ authors, year: paper.year });
  const art = getArtifact(paper.id, 'analysis');

  const rows = db
    .prepare('SELECT id,type,position,text,image_file,note FROM highlights WHERE paper_id=?')
    .all(paper.id) as unknown as HighlightRow[];
  const copies: [string, string][] = [];
  const highlights: NoteHighlight[] = rows.map((h) => {
    const pos = JSON.parse(h.position) as { boundingRect?: { pageNumber?: number; y1?: number } };
    let attachment: string | null = null;
    if (h.type === 'area' && h.image_file && existsSync(imagePath(h.image_file))) {
      attachment = attachmentName(key, h.id);
      copies.push([imagePath(h.image_file), attachment]);
    }
    return {
      id: h.id,
      type: h.type,
      page: pos.boundingRect?.pageNumber ?? 1,
      y: pos.boundingRect?.y1 ?? 0,
      text: h.text,
      note: h.note,
      attachment,
    };
  });

  const note = buildNote({
    paper: {
      title: paper.title,
      authors,
      year: paper.year,
      journal: paper.journal,
      volume: paper.volume,
      issue: paper.issue,
      pages: paper.pages,
      doi: paper.doi,
      fieldLabel: isFieldId(paper.field) ? FIELD_LABELS[paper.field] : null,
    },
    tags: (body.tags ?? []).map((t) => t.trim()).filter(Boolean),
    analysis: exportAnalysis(paper.id) || null,
    engine: art?.engine ?? null,
    pdfPath: paper.pdf_file ? pdfVaultPath(paper.id, PATHS.pdfs, vault) : null,
    highlights,
    relatedNotes: (body.relatedNotes ?? []).map((r) => r.trim()).filter(Boolean),
  });

  if (copies.length) {
    const attachDir = vaultDirectory(vault, ['Attachments', 'paper-reader'], true);
    for (const [from, name] of copies) {
      const to = join(attachDir, name);
      const existing = lstatSync(to, { throwIfNoEntry: false });
      if (existing && (!existing.isFile() || existing.nlink !== 1)) {
        throw new HttpError(409, `첨부 파일을 저장할 수 없습니다: ${name}`);
      }
      copyFileSync(from, to);
    }
  }
  return c.json({ path: writeNote(note) });
});
