'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { getPopoverPosition } = require('../window-position.cjs');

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

const {getMenuBarPopoverPosition}=require('../window-position.cjs');
const displays=[{bounds:{x:0,y:0,width:1512,height:1006},workArea}];
test('first launch with zero, hidden or invalid tray coordinates starts at the current screen top right',()=>{
 for (const bounds of [{x:0,y:0,width:0,height:0},{x:-10000,y:-10000,width:24,height:24},{x:NaN,y:0,width:24,height:24}]) {
  assert.deepEqual(getMenuBarPopoverPosition(bounds,windowBounds,displays,displays[0]),{x:984,y:33,anchoredToTray:false});
 }
});
test('a visible tray uses the same anchor on startup and later clicks, including a secondary screen',()=>{
 const secondary={bounds:{x:-1920,y:-200,width:1920,height:1080},workArea:{x:-1920,y:-175,width:1920,height:1055}};
 const bounds={x:-300,y:-200,width:24,height:25};
 assert.deepEqual(getMenuBarPopoverPosition(bounds,windowBounds,[...displays,secondary],displays[0]),{...getPopoverPosition(bounds,windowBounds,secondary.workArea),anchoredToTray:true});
 assert.equal(getMenuBarPopoverPosition({x:1210,y:0,width:26,height:25},windowBounds,displays,displays[0]).x,963);
 assert.deepEqual(getMenuBarPopoverPosition({x:0,y:0,width:0,height:0},windowBounds,[...displays,secondary],secondary),{x:-528,y:-167,anchoredToTray:false});
});
