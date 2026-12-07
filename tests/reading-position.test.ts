import { expect, it } from 'vitest';
import { readingPosition } from '../src/web/pdf/readingPosition';

it('opens below a high selection and keeps right-edge actions inside the narrow pane', () => {
  expect(readingPosition(
    { width: 240, height: 490 }, { x: 233, top: 22, bottom: 36 }, { width: 200, height: 150 },
  )).toEqual({ left: 32, top: 42 });
});

it('opens above a selection at the bottom without following the zoomed page outside the viewport', () => {
  expect(readingPosition(
    { width: 212, height: 265 }, { x: 480, top: 233, bottom: 248 }, { width: 196, height: 180 },
  )).toEqual({ left: 8, top: 47 });
});

it('keeps a viewport-tall card usable even when the selection consumes the available space', () => {
  const position = readingPosition(
    { width: 218, height: 205 }, { x: 109, top: 57, bottom: 154 }, { width: 192, height: 189 },
  );
  expect(position).toEqual({ left: 13, top: 8 });
});
