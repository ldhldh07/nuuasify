import test from "node:test";
import assert from "node:assert/strict";
import { attentionReasons, isUnreadMention } from "../attention-policy.js";
const card = (patch={}) => ({issue:{assignedToMe:true,statusCategory:"indeterminate"},mergeRequests:[],...patch});
test("attention reasons use explicit follow-up/review/failed active pipeline facts",()=>{
  const mr={state:"opened",pipelineStatus:"failed",reviewerAssigned:true,reviewState:"unreviewed",url:"https://git.example.com/a/b/-/merge_requests/1"};
  assert.deepEqual(attentionReasons(card({mergeRequests:[mr]})).map(r=>r.kind),["review-request","pipeline-failed"]);
  assert.equal(attentionReasons(card({followUp:{label:"Check Jira",url:"https://team.example.com/browse/DEMO-1"}}))[0].kind,"jira-status-check");
  for(const state of ["merged","closed"]) assert.equal(attentionReasons(card({mergeRequests:[{...mr,state}]})).length,0);
  assert.equal(attentionReasons(card({issue:{assignedToMe:false},mergeRequests:[{...mr,reviewerAssigned:false}]})).length,0);
  assert.equal(attentionReasons(card({mergeRequests:[{...mr,reviewerAssigned:false,pipelineStatus:"canceled"}]})).length,0);
});
test("brief mentions are explicit unread metadata, not title guesses",()=>{
  assert.equal(isUnreadMention({read:false,eventType:"jira-mention"}),true);
  assert.equal(isUnreadMention({read:false,eventType:"directly_addressed"}),true);
  assert.equal(isUnreadMention({read:true,eventType:"mention"}),false);
  assert.equal(isUnreadMention({read:false,title:"Someone mentioned a topic"}),false);
});
