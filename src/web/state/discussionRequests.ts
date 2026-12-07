import type { AskInput } from '../types';

/** `undefined` before the thread list loads; `null` for the first unsaved discussion. */
export type DiscussionDestination = string | null | undefined;

type RequestStatus = { status: 'queued' | 'sending' } | { status: 'failed'; error: string };

export type DiscussionRequest = {
  nonce: number;
  ask: AskInput;
  destination: DiscussionDestination;
} & RequestStatus;

export type DiscussionRequests = { destination: DiscussionDestination; entries: DiscussionRequest[] };

export type DiscussionAction =
  | { type: 'select'; id: string | null; fromDraft?: boolean }
  | { type: 'enqueue'; nonce: number; ask: AskInput }
  | { type: 'start'; nonce: number }
  | { type: 'finish'; nonce: number; error: string | null }
  | { type: 'retry'; nonce: number; destination?: string | null }
  | { type: 'dismiss'; nonce: number };

export const initialDiscussion: DiscussionRequests = { destination: undefined, entries: [] };

export function discussionRequests(state: DiscussionRequests, action: DiscussionAction): DiscussionRequests {
  switch (action.type) {
    case 'select': {
      const { id, fromDraft } = action;
      // The initial selection resolves pre-load requests. Creating the first discussion
      // binds the whole batch intended for that draft, including any failed requests.
      const unbound = fromDraft ? null : undefined;
      const entries = state.entries.some((entry) => entry.destination === unbound)
        ? state.entries.map((entry) => entry.destination === unbound ? { ...entry, destination: id } : entry)
        : state.entries;
      return { destination: id, entries };
    }
    case 'enqueue':
      return { ...state, entries: [...state.entries, { nonce: action.nonce, ask: action.ask, destination: state.destination, status: 'queued' }] };
    case 'start':
      return { ...state, entries: state.entries.map((entry) => entry.nonce === action.nonce ? { ...entry, status: 'sending' } : entry) };
    case 'finish': {
      const { nonce, error } = action;
      const entries = error === null
        ? state.entries.filter((entry) => entry.nonce !== nonce)
        : state.entries.map((entry): DiscussionRequest => entry.nonce === nonce ? { ...entry, status: 'failed', error } : entry);
      return { ...state, entries };
    }
    case 'retry': {
      const entry = state.entries.find((request) => request.nonce === action.nonce && request.status === 'failed');
      if (!entry) return state;
      const { nonce, ask, destination } = entry;
      const retry: DiscussionRequest = { nonce, ask, destination: action.destination === undefined ? destination : action.destination, status: 'queued' };
      return { ...state, entries: [...state.entries.filter((request) => request !== entry), retry] };
    }
    case 'dismiss':
      return { ...state, entries: state.entries.filter((entry) => entry.nonce !== action.nonce || entry.status === 'sending') };
  }
}
