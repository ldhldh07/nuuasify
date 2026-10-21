import test from "node:test";
import assert from "node:assert/strict";
import { buildWorkboard } from "./workboard.js";
import { renderWorkboard as renderWorkView } from "../desktop/features/work/view.js";
import { selectWorkView } from "../desktop/features/work/presenter.js";
const renderWorkboard = (work, notifications, options) => renderWorkView(selectWorkView(work, notifications, options));

const issue = (key, patch = {}) => ({ key, title: "Task", url: `https://team.atlassian.net/browse/${key}`, assignedToMe: true, statusCategory: "indeterminate", ...patch });
const mr = (patch = {}) => ({ id: "m", accountId: "g", iid: 1, title: "MR", linkedKeys: ["DEMO-1"], reviewerAssigned: true, reviewState: "unreviewed", ...patch });
const work = (issues = [], mergeRequests = []) => ({ accounts: [{ provider: "atlassian", issues }, { provider: "gitlab", mergeRequests }] });
test("work aggregation accepts frozen inputs and produces repeatable results", () => {
  const freeze = value => {
    if (value && typeof value === "object") {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  const data = freeze(work([issue("DEMO-1")], [mr()]));
  const notifications = freeze([{ id: "n", accountId: "a", product: "jira", read: false,
    url: "https://team.atlassian.net/browse/DEMO-1", timestamp: "2026-10-21T00:00:00Z" }]);
  const before = structuredClone({ data, notifications });
  assert.deepEqual(buildWorkboard(data, notifications), buildWorkboard(data, notifications));
  assert.deepEqual({ data, notifications }, before);
});
test("read notifications do not complete assigned work; exact ticket keys combine MR and all original events", () => {
  const notifications = [0, 1].map(id => ({ id, product: "jira", title: "Comment", url: `https://team.atlassian.net/browse/DEMO-1?focusedCommentId=${id}`, read: true }));
  const board = buildWorkboard(work([issue("DEMO-1"), issue("DEMO-12", { assignedToMe: false })], [mr()]), notifications);
  assert.equal(board.mine, 1);assert.equal(board.total, 2);
  assert.equal(board.cards[0].notifications.length, 2);
  assert.equal(board.cards[0].mergeRequests.length, 1);
  assert.equal(board.cards[0].actions.length, 2);
  assert.equal(board.cards[0].unread, 0);
});
test("completed tickets and completed reviews leave my turn; draft and unknown review states are handled honestly", () => {
  assert.equal(buildWorkboard(work([issue("DEMO-1", { statusCategory: "done" })], [mr({ reviewState: "reviewed" })])).mine, 0);
  assert.equal(buildWorkboard(work([], [mr({ draft: true })])).mine, 0);
  const unknown = buildWorkboard(work([], [mr({ reviewState: "unknown" })]), [], {mode:"reviews"});
  assert.match(unknown.cards[0].actions[0].label, /미확인/);
});
test("only explicit unread mention events become actions; hosts are separate and cross-site MR linking is withheld", () => {
  const events = [{ product: "jira", eventType: "comment", title: "mention-like text", url: "https://team.atlassian.net/browse/DEMO-1", read: false },
    { product: "jira", eventType: "jira-mention", url: "https://other.atlassian.net/browse/DEMO-1", read: false }];
  const result = buildWorkboard(work([], [mr()]), events, { mode: "tickets" });
  assert.equal(result.total, 3);assert.equal(result.mine, 1);assert.equal(result.reviews, 1);
  assert.equal(result.cards.filter(card => card.key).flatMap(card => card.mergeRequests).length, 0);
  assert.equal(buildWorkboard(work(), events.map(item => ({ ...item, read: true }))).mine, 0);
});
test("work search includes related project names and remote titles are escaped", () => {
  const data = work([issue("DEMO-1", { title: '<img src=x onerror="alert(1)">', parent: { key:"DEMO-99",title:'<img src=x onerror="alert(2)">',url:"https://team.atlassian.net/browse/DEMO-99" } })], [mr({ project: "example-design-system" })]);
  assert.equal(buildWorkboard(data, [], { query: "design-system" }).cards.length, 1);
  assert.equal(buildWorkboard(data, [], { query: "DEMO-99" }).cards.length, 1);
  const view = renderWorkboard(data, [], { mode: "tickets", query: "", expanded: new Set() });
  assert.ok(!view.includes('<img src=x'));assert.ok(view.includes("&lt;img"));
});
test("reporter, cc reference and watching are distinct from assigned action and can be searched", () => {
  const data = work([
    issue("DEMO-1", { assignedToMe: false, reportedByMe: true, watching: true, assignee: "Other", statusCategory: "done" }),
    issue("DEMO-2", { assignedToMe: false, referencedByMe: true, watching: false, assignee: "Other", statusCategory: "done" }),
  ]);
  const board = buildWorkboard(data, [], { mode: "tickets" });
  assert.equal(board.mine, 0);assert.deepEqual(board.cards[0].relationships, ["reporter", "watcher"]);assert.deepEqual(board.cards[1].relationships, ["reference"]);
  assert.equal(buildWorkboard(data, [], { mode: "tickets", query: "참조자" }).cards[0].key, "DEMO-2");
  const view = renderWorkboard(data, [], { mode: "tickets", expanded: new Set() });
  assert.match(view, /data-role="reporter">보고자/);assert.match(view, /data-role="reference">참조자/);assert.match(view, /담당자 Other/);
});

test("explicit MR links join the right Jira site, deduplicate key matches and do not turn merged reviews into actions", () => {
  const url='https://git.example.com/team/web/-/merge_requests/7';
  const data=work([issue('DEMO-1',{assignedToMe:false,statusCategory:'done',mergeRequestLinks:[{url,iid:7,project:'team/web',source:'comment',commentUrl:'https://team.atlassian.net/browse/DEMO-1?focusedCommentId=2'}]}),issue('DEMO-1',{url:'https://other.atlassian.net/browse/DEMO-1',assignedToMe:false,statusCategory:'done'})], [mr({url,iid:7,state:'merged',title:'Historical fix',linkedIssues:['https://team.atlassian.net/browse/DEMO-1'],metadataKnown:true})]);
  const board=buildWorkboard(data,[],{mode:'tickets'});
  assert.equal(board.mine,0);assert.equal(board.cards[0].mergeRequests.length,1);assert.equal(board.cards[1].mergeRequests.length,0);
  assert.equal(board.cards[0].mergeRequests[0].source,'comment');
  assert.equal(board.cards[0].mergeRequests[0].title,'Historical fix');
  const view=renderWorkboard(data,[],{mode:'tickets',expanded:new Set()});
  assert.match(view,/내 업무/);assert.match(view,/리뷰 요청/);assert.doesNotMatch(view,/댓글에서 연결/);assert.match(view,/병합됨/);assert.doesNotMatch(view,/연결 댓글/);
});
test("a directly linked MR stays available with unknown state if GitLab details are inaccessible",()=>{
  const data=work([issue('DEMO-1',{mergeRequestLinks:[{url:'https://git.example.com/a/b/-/merge_requests/7',iid:7,source:'comment'}]})]);
  const board=buildWorkboard(data);
  assert.equal(board.cards[0].mergeRequests[0].metadataKnown,false);
  const view=renderWorkboard(data,[],{mode:'mine',expanded:new Set()});
  assert.match(view,/상태 미확인/);assert.doesNotMatch(view,/리뷰 대기/);
});

test("work and reviews are separate and review view only shows pending MRs", () => {
  const data = work([issue("DEMO-1")], [mr(), mr({id:"merged",state:"merged"}), mr({id:"standalone",linkedKeys:[],url:"https://git.example.com/a/b/-/merge_requests/2"})]);
  const own=buildWorkboard(data), reviews=buildWorkboard(data,[],{mode:"reviews"});
  assert.equal(own.mine,1);assert.equal(own.reviews,2);assert.equal(own.cards.length,1);
  assert.equal(reviews.cards.length,2);assert.equal(reviews.cards[0].mergeRequests.length,1);
  assert.ok(reviews.cards.every(card=>card.actions.every(action=>action.kind==="review")));
});
test("post-merge guidance is limited to my unfinished work when all connected MRs are merged", () => {
  const data=work([issue("DEMO-1")],[mr({state:"merged"})]);
  assert.equal(buildWorkboard(data).cards[0].followUp.kind,"jira-status-check");
  for(const state of ["opened","closed","unknown"]) assert.equal(buildWorkboard(work([issue("DEMO-1")],[mr({state:"merged"}),mr({id:"other",url:"https://git.example.com/a/b/-/merge_requests/2",state})])).cards[0].followUp,null);
  assert.equal(buildWorkboard(work([issue("DEMO-1",{statusCategory:"done"})],[mr({state:"merged"})]),[],{mode:"tickets"}).cards[0].followUp,null);
  assert.equal(buildWorkboard(work([issue("DEMO-1",{assignedToMe:false,reportedByMe:true})],[mr({state:"merged"})]),[],{mode:"tickets"}).cards[0].followUp,null);
});

test("cold and partially loaded work counts use placeholders but cached refresh and known zero stay resolved", () => {
  const options={mode:"mine",busy:true,expanded:new Set()};
  const cold=renderWorkboard({accounts:[],loaded:false},[],options);
  assert.equal((cold.match(/class="skeleton skeleton-count"/g)||[]).length,3);
  assert.ok(cold.includes('loading-skeleton--work'));assert.ok(!cold.includes('<span>0</span>'));
  const cached={accounts:[{provider:"atlassian",lastSyncAt:1234,issues:[issue("DEMO-1")]}],loaded:true};
  const partial=renderWorkboard({accounts:[...cached.accounts,{provider:"gitlab",lastSyncAt:null,loading:true}]},[],options);
  assert.equal((partial.match(/class="skeleton skeleton-count"/g)||[]).length,3);
  assert.ok(partial.includes('data-work-card='));assert.ok(!partial.includes('loading-skeleton--work'));
  const refresh=renderWorkboard(cached,[],options);
  assert.ok(!refresh.includes('skeleton-count'));assert.ok(refresh.includes('data-work-card='));
  const empty=renderWorkboard({loaded:true,accounts:[{lastSyncAt:1234}]},[],options);
  assert.ok(empty.includes('<span>0</span>'));assert.ok(!empty.includes('loading-skeleton'));
  const error=renderWorkboard({loaded:false,accounts:[]},[],{...options,error:"Failed",busy:false});
  assert.ok(!error.includes('loading-skeleton'));assert.ok(error.includes('Failed'));
});

test("a comment-linked MR for another ticket is a reference and cannot finish or block the current task",async()=>{
 const {attentionReasons}=await import('./attention-policy.js');
 const url='https://git.example.com/team/app/-/merge_requests/38';
 const data=work([issue('DEMO-1',{mergeRequestLinks:[{url,iid:38,source:'comment'}]})],[mr({url,iid:38,title:'[DEMO-2] Other task',primaryKeys:['DEMO-2'],linkedKeys:['DEMO-2'],linkedIssues:['https://team.atlassian.net/browse/DEMO-1'],reviewerAssigned:false,state:'merged'})]);
 let card=buildWorkboard(data).cards[0];
 assert.equal(card.mergeRequests[0].relationship,'comment-mention');assert.equal(card.followUp,null);
 data.accounts[1].mergeRequests[0].state='opened';data.accounts[1].mergeRequests[0].pipelineStatus='failed';
 card=buildWorkboard(data).cards[0];assert.deepEqual(attentionReasons(card),[]);
 data.accounts[1].mergeRequests[0].primaryKeys=['DEMO-1'];
 card=buildWorkboard(data).cards[0];assert.equal(card.mergeRequests[0].relationship,'work');assert.equal(attentionReasons(card)[0].kind,'pipeline-failed');
});
