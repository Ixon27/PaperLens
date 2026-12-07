import type { ModelSpec } from './models';

export const EXPORT_FILENAME_HINT = '파일 이름은 .md로 끝나야 하며 /, \\, .. 등 사용할 수 없는 문자를 포함할 수 없습니다.';

export function validExportFilename(filename: string): boolean {
  return filename.length > 3 && filename.endsWith('.md') && !filename.includes('..')
    && !/[<>:"/\\|?*]/.test(filename) && !/\p{Cc}/u.test(filename);
}

export type ExportTarget =
  | { kind: 'new'; filename: string }
  | { kind: 'exists'; filename: string; revision: string }
  | { kind: 'blocked'; filename: string; message: string };

export interface OverwriteConsent {
  filename: string;
  revision: string;
}

export interface ExportNaming {
  filename: string;
  tags: string[];
}

export interface ExportPreview extends ExportNaming {
  target: ExportTarget;
  relatedSuggestions: string[];
  hasAnalysis: boolean;
  model: ModelSpec;
}

export interface ExportSuggestion extends ExportNaming {
  by: ModelSpec;
}
