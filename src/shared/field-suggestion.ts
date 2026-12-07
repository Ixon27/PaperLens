import type { FieldId } from './fields';
import type { EngineId } from './models';

export type FieldSuggestion =
  | { status: 'suggested'; suggested: FieldId; engine: EngineId | null }
  | { status: 'unrecognized' }
  | { status: 'unavailable'; reason: 'usage' | 'auth' | 'missing'; alternate: EngineId | null };
