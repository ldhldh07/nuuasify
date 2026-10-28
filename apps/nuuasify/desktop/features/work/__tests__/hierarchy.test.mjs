import test from 'node:test';
import assert from 'node:assert/strict';
import { selectWorkView } from '../presenter.js';
const url=key=>`https://team.atlassian.net/browse/${key}`;
const child={key:'DEMO-2',title:'Unique child',url:url('DEMO-2'),accountId:'a',assignedToMe:true,statusCategory:'indeterminate',parent:{key:'DEMO-1',title:'Parent',url:url('DEMO-1')}};
const parent={key:'DEMO-1',title:'Parent',url:url('DEMO-1'),accountId:'a',assignedToMe:true,statusCategory:'indeterminate',children:{items:[child,{key:'DEMO-3',url:url('DEMO-3'),statusCategory:'done'}]}};
const work={loaded:true,accounts:[{lastSyncAt:1,issues:[parent,child]}]};
test('view counts actual tickets and removes nested duplicates from optional child summary',()=>{
 const view=selectWorkView(work,[]);
 assert.equal(view.tabs[0].count,2);assert.equal(view.groups[0].count,2);assert.equal(view.cards.length,1);
 assert.equal(view.cards[0].nestedWork[0].key,'DEMO-2');assert.equal(view.cards[0].children.items.length,1);
 assert.equal(view.cards[0].children.label,'다른 하위 작업');assert.equal(view.cards[0].children.completed,1);
});
test('child-only search stays standalone and does not pull an unmatched parent into results',()=>{
 const view=selectWorkView(work,[],{query:'Unique child'});
 assert.equal(view.cards.length,1);assert.equal(view.cards[0].key,'DEMO-2');assert.deepEqual(view.cards[0].nestedWork,[]);
 assert.equal(view.groups[0].count,1);assert.equal(view.tabs[0].count,2);
});

test('role badge replaces the duplicate assigned reason while deployment and mentions remain',()=>{
 const issue={...child,status:'진행중',deploymentStatus:'Dev 배포',parent:null};
 const notification={id:'mention',accountId:'a',product:'jira',url:issue.url,read:false,eventType:'mention'};
 const view=selectWorkView({loaded:true,accounts:[{lastSyncAt:1,issues:[issue]}]},[notification]);
 const card=view.cards[0];
 assert.ok(card.relationships.includes('assignee'));
 assert.equal(card.actions.some(action=>action.kind==='assigned'),false);
 assert.ok(card.actions.some(action=>action.kind==='mention'));
 assert.equal(card.issue.deploymentStatus,'Dev 배포');
 assert.equal(view.tabs[0].count,1);
});
