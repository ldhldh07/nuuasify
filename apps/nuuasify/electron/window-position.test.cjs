'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { getPopoverPosition } = require('./window-position.cjs');

const windowBounds = { width: 520, height: 640 };
const workArea = { x: 0, y: 25, width: 1512, height: 957 };

test('centers the popover under a macOS menu bar item', () => {
  const result = getPopoverPosition(
    { x: 1210, y: 0, width: 26, height: 25 },
    windowBounds,
    workArea,
  );

  assert.deepEqual(result, { x: 963, y: 33 });
});

test('keeps the popover inside the right edge', () => {
  const result = getPopoverPosition(
    { x: 1500, y: 0, width: 20, height: 25 },
    windowBounds,
    workArea,
  );

  assert.equal(result.x, 984);
});

test('opens above a tray placed at the bottom of the screen', () => {
  const result = getPopoverPosition(
    { x: 1200, y: 982, width: 24, height: 24 },
    windowBounds,
    { x: 0, y: 0, width: 1512, height: 1006 },
  );

  assert.equal(result.y, 335);
});

test('clamps oversized windows to the work area origin', () => {
  const result = getPopoverPosition(
    { x: 0, y: 0, width: 20, height: 20 },
    { width: 800, height: 900 },
    { x: 100, y: 40, width: 600, height: 700 },
  );

  assert.deepEqual(result, { x: 108, y: 48 });
});
