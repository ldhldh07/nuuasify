import test from 'node:test';
import assert from 'node:assert/strict';
import { groupAssignedWork } from '../work-hierarchy.js';
const card=(key,parent='',patch={})=>({id:key,key,url:`https://team.example/browse/${key}`,issue:{accountId:'a',assignedToMe:true,statusCategory:'indeterminate',parent:parent?{url:`https://team.example/browse/${parent}`}:null,...patch}});
const flatten=nodes=>nodes.flatMap(node=>[node.card.id,...flatten(node.children)]);
test('same-account assigned siblings nest without losing tickets and urgent child sets root position',()=>{
 const cards=[card('C','P'),card('X'),card('P'),card('D','P')];
 const result=groupAssignedWork(cards);
 assert.deepEqual(result.map(n=>n.card.id),['P','X']);
 assert.deepEqual(result[0].children.map(n=>n.card.id),['C','D']);
 assert.deepEqual([...flatten(result)].sort(),cards.map(c=>c.id).sort());
 assert.equal(cards[0].id,'C');
});
test('different status, account, role, absent parent, done mentions and search remain independent',()=>{
 for(const patch of [{statusCategory:'new'},{accountId:'b'},{assignedToMe:false},{status:'Ready for Release'},{statusCategory:'done'},{accountId:undefined}]){
  assert.equal(groupAssignedWork([card('P'),card('C','P',patch)]).length,2);
 }
 for(const options of [{query:'child'},{mode:'reviews'},{mode:'tickets'}]) assert.equal(groupAssignedWork([card('P'),card('C','P')],options).length,2);
 assert.equal(groupAssignedWork([card('C','P')]).length,1);
 const foreign=card('P');foreign.url='https://other.example/browse/P';
 assert.equal(groupAssignedWork([foreign,card('C','P')]).length,2);
});
test('follow-up has its own group, cycles and their descendants remain flat, multi-level trees keep every node',()=>{
 const child={...card('C','P'),followUp:{kind:'jira-status-check'}};
 assert.equal(groupAssignedWork([card('P'),child]).length,2);
 assert.deepEqual(flatten(groupAssignedWork([card('A','B'),card('B','A'),card('C','A')])),['A','B','C']);
 assert.deepEqual(flatten(groupAssignedWork([card('C','B'),card('B','A'),card('A')])),['A','B','C']);
});
