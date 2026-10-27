import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationCard } from '../adapter.js';
import { visibleNotifications } from '../model.js';
const item={id:'1',accountId:'a',product:'gitlab',title:'Feature MR',read:false,timestamp:'2026-01-01'};
test('GitLab event labels preserve the distinction between request and submitted review',()=>{
  assert.equal(notificationCard({...item,eventType:'approval_required'},{}).eventLabel,'승인 필요');
  assert.equal(notificationCard({...item,eventType:'review_submitted'},{}).eventLabel,'리뷰 제출');
  assert.equal(notificationCard({...item,eventType:'unknown'},{}).eventLabel,'GitLab 알림');
  assert.equal(notificationCard({...item,product:'jira',eventType:'assigned'},{}).eventLabel,'');
  assert.equal(notificationCard(item,{}).title,'Feature MR');
});
test('event type labels are searchable without changing original titles',()=>{
  const review={...item,eventType:'review_requested'};
  assert.deepEqual(visibleNotifications([review],{query:'리뷰 요청'}),[review]);
  assert.deepEqual(visibleNotifications([review],{query:'승인 완료'}),[]);
});
