'use strict';

const WINDOW_GAP = 7;
const SCREEN_MARGIN = 8;

function clamp(value, minimum, maximum) {
  if (maximum < minimum) return minimum;
  return Math.min(Math.max(value, minimum), maximum);
}

function getPopoverPosition(trayBounds, windowBounds, workArea) {
  const centeredX = trayBounds.x + trayBounds.width / 2 - windowBounds.width / 2;
  const maximumX = workArea.x + workArea.width - windowBounds.width - SCREEN_MARGIN;
  const x = clamp(Math.round(centeredX), workArea.x + SCREEN_MARGIN, maximumX);

  const spaceBelow = workArea.y + workArea.height - (trayBounds.y + trayBounds.height);
  const opensBelow = spaceBelow >= windowBounds.height + WINDOW_GAP;
  const preferredY = opensBelow
    ? trayBounds.y + trayBounds.height + WINDOW_GAP
    : trayBounds.y - windowBounds.height - WINDOW_GAP;
  const maximumY = workArea.y + workArea.height - windowBounds.height - SCREEN_MARGIN;
  const y = clamp(Math.round(preferredY), workArea.y + SCREEN_MARGIN, maximumY);

  return { x, y };
}

function getMenuBarPopoverPosition(trayBounds, windowBounds, displays, activeDisplay) {
  const valid = trayBounds && [trayBounds.x,trayBounds.y,trayBounds.width,trayBounds.height].every(Number.isFinite)
    && trayBounds.width > 0 && trayBounds.height > 0;
  const center = valid ? {x:trayBounds.x+trayBounds.width/2,y:trayBounds.y+trayBounds.height/2} : null;
  const display = center && displays.find(({bounds})=>center.x >= bounds.x && center.x < bounds.x+bounds.width
    && center.y >= bounds.y && center.y < bounds.y+bounds.height);
  if (display) return {...getPopoverPosition(trayBounds,windowBounds,display.workArea),anchoredToTray:true};
  const area = activeDisplay.workArea;
  return {x:Math.max(area.x+SCREEN_MARGIN,area.x+area.width-windowBounds.width-SCREEN_MARGIN),y:area.y+SCREEN_MARGIN,anchoredToTray:false};
}

module.exports = { getPopoverPosition, getMenuBarPopoverPosition };
