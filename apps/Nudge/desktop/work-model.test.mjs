import test from "node:test";
import assert from "node:assert/strict";
import { buildWorkboard } from "./work-model.js";
import { renderWorkboard } from "./work-view.js";

const issue = (key, patch = {}) => ({ key, title: "Task", url: `https://team.atlassian.net/browse/${key}`, assignedToMe: true, statusCategory: "indeterminate", ...patch });
const mr = (patch = {}) => ({ id: "m", accountId: "g", iid: 1, title: "MR", linkedKeys: ["DEMO-1"], reviewerAssigned: true, reviewState: "unreviewed", ...patch });
const work = (issues = [], mergeRequests = []) => ({ accounts: [{ provider: "atlassian", issues }, { provider: "gitlab", mergeRequests }] });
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
  const unknown = buildWorkboard(work([], [mr({ reviewState: "unknown" })]));
  assert.match(unknown.cards[0].actions[0].label, /미확인/);
});
test("only explicit unread mention events become actions; hosts are separate and cross-site MR linking is withheld", () => {
  const events = [{ product: "jira", eventType: "comment", title: "mention-like text", url: "https://team.atlassian.net/browse/DEMO-1", read: false },
    { product: "jira", eventType: "jira-mention", url: "https://other.atlassian.net/browse/DEMO-1", read: false }];
  const result = buildWorkboard(work([], [mr()]), events, { mode: "tickets" });
  assert.equal(result.total, 3);assert.equal(result.mine, 2);
  assert.equal(result.cards.filter(card => card.key).flatMap(card => card.mergeRequests).length, 0);
  assert.equal(buildWorkboard(work(), events.map(item => ({ ...item, read: true }))).mine, 0);
});
test("work search includes related project names and remote titles are escaped", () => {
  const data = work([issue("DEMO-1", { title: '<img src=x onerror="alert(1)">' })], [mr({ project: "example-design-system" })]);
  assert.equal(buildWorkboard(data, [], { query: "design-system" }).cards.length, 1);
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
  assert.match(view, /내 관계 · 보고자/);assert.match(view, /내 관계 · 참조자/);assert.match(view, /담당자 Other/);
});

test("explicit MR links join the right Jira site, deduplicate key matches and do not turn merged reviews into actions", () => {
  const url='https://git.example.com/team/web/-/merge_requests/7';
  const data=work([issue('DEMO-1',{assignedToMe:false,statusCategory:'done',mergeRequestLinks:[{url,iid:7,project:'team/web',source:'comment',commentUrl:'https://team.atlassian.net/browse/DEMO-1?focusedCommentId=2'}]}),issue('DEMO-1',{url:'https://other.atlassian.net/browse/DEMO-1',assignedToMe:false,statusCategory:'done'})], [mr({url,iid:7,state:'merged',title:'Historical fix',linkedIssues:['https://team.atlassian.net/browse/DEMO-1'],metadataKnown:true})]);
  const board=buildWorkboard(data,[],{mode:'tickets'});
  assert.equal(board.mine,0);assert.equal(board.cards[0].mergeRequests.length,1);assert.equal(board.cards[1].mergeRequests.length,0);
  assert.equal(board.cards[0].mergeRequests[0].source,'comment');
  assert.equal(board.cards[0].mergeRequests[0].title,'Historical fix');
  const view=renderWorkboard(data,[],{mode:'tickets',expanded:new Set()});
  assert.match(view,/내 업무·리뷰/);assert.match(view,/댓글에서 연결/);assert.match(view,/병합됨/);assert.match(view,/연결 댓글/);
});
test("a directly linked MR stays available with unknown state if GitLab details are inaccessible",()=>{
  const data=work([issue('DEMO-1',{mergeRequestLinks:[{url:'https://git.example.com/a/b/-/merge_requests/7',iid:7,source:'comment'}]})]);
  const board=buildWorkboard(data);
  assert.equal(board.cards[0].mergeRequests[0].metadataKnown,false);
  const view=renderWorkboard(data,[],{mode:'mine',expanded:new Set()});
  assert.match(view,/상태 미확인/);assert.doesNotMatch(view,/리뷰 대기/);
});
