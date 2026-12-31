/** Remote-control / keyboard key mapping (LG webOS key codes + desktop fallbacks). */

export type Action =
  | 'left' | 'right' | 'up' | 'down' | 'ok' | 'back'
  | 'play' | 'pause' | 'playpause' | 'stop' | 'ff' | 'rw'
  | 'red' | 'green' | 'yellow' | 'blue';

const CODES: Record<number, Action> = {
  37: 'left',
  38: 'up',
  39: 'right',
  40: 'down',
  13: 'ok',
  461: 'back', // webOS Back
  27: 'back', // Escape
  8: 'back', // Backspace
  415: 'play',
  19: 'pause',
  10252: 'playpause',
  179: 'playpause',
  32: 'playpause', // Space
  413: 'stop',
  417: 'ff',
  412: 'rw',
  403: 'red',
  404: 'green',
  405: 'yellow',
  406: 'blue',
};

export function keyAction(e: KeyboardEvent): Action | undefined {
  return CODES[e.keyCode];
}
