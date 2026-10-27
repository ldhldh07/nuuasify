import test from 'node:test';
import assert from 'node:assert/strict';
import { disclosureScrollDelta } from '../disclosure-scroll.js';
const bounds={viewportTop:100,viewportBottom:600,triggerTop:500};
test('short expanded content scrolls only enough to reveal its end',()=>{
  assert.equal(disclosureScrollDelta({...bounds,panelBottom:700}),116);
  assert.equal(disclosureScrollDelta({...bounds,panelBottom:580}),0);
});
test('long or loading content keeps the trigger near the top instead of jumping to the end',()=>{
  assert.equal(disclosureScrollDelta({...bounds,panelBottom:1400}),384);
  assert.equal(disclosureScrollDelta({...bounds,panelBottom:700,loading:true}),384);
  assert.equal(disclosureScrollDelta({...bounds,triggerTop:105,panelBottom:1400}),0);
});
