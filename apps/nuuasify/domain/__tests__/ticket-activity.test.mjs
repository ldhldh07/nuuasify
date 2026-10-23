import test from "node:test";
import assert from "node:assert/strict";
import { buildTicketTimeline } from "../ticket-activity.js";
import { renderWorkboard as renderWorkView } from "../../desktop/features/work/view.js";
import { selectWorkView } from "../../desktop/features/work/presenter.js";
const renderWorkboard = (work, notifications, options) => renderWorkView(selectWorkView(work, notifications, options));

const url = "https://team.atlassian.net/browse/DEMO-1";
const date = n => `2026-10-20T${String(n).padStart(2,"0")}:00:00Z`;
const card = patch => ({id:`https://team.atlassian.net:DEMO-1`,key:"DEMO-1",url,notifications:[],mergeRequests:[],...patch});

test("only Jira status and main MR source dates form the timeline; updatedAt never invents history", () => {
  const original=card({notifications:[{id:"n",timestamp:date(13),title:"Notification",read:false}],mergeRequests:[
    {id:1,iid:7,url:"https://git.example.com/g/p/-/merge_requests/7",relationship:"work",title:"Fix",createdAt:date(9),mergedAt:date(14),updatedAt:date(20),reviewState:"approved",authorName:"Author",mergedByName:"Merger"},
    {id:2,iid:8,relationship:"work",state:"merged",updatedAt:date(22)},
    {id:3,iid:9,relationship:"comment-mention",createdAt:date(12),mergedAt:date(15)},
  ]});
  const before=JSON.stringify(original);
  const timeline=buildTicketTimeline(original,{comments:{items:[{id:1,text:"Comment",createdAt:date(11)}]},changes:{items:[{id:1,from:"To do",to:"In progress",timestamp:date(10)}]}});
  assert.deepEqual(timeline.items.map(e=>e.kind),["mr-merged","status","mr-created"]);
  assert.equal(timeline.items[0].actorName,"Merger");assert.equal(timeline.items[1].timestamp,date(10));
  assert.equal(JSON.stringify(original),before);
});

test("comments, created notifications and reference MRs stay out, while standalone MR milestones remain",()=>{
  const original=card({notifications:[{id:1,eventType:"created",timestamp:date(11),url:`${url}?focusedCommentId=42`}],mergeRequests:[
    {id:1,relationship:"comment-mention",createdAt:date(10),mergedAt:date(12)},
    {id:2,relationship:"description-link",closedAt:date(13)},
    {id:3,relationship:"work",metadataKnown:false,mergedAt:date(14)},
  ]});
  const data={comments:{items:[{id:42,text:"Integration comment",createdAt:date(11)},{id:43,text:"Human comment",createdAt:"invalid"}]}};
  assert.deepEqual(buildTicketTimeline(original,data),{items:[],total:0,truncated:false,undated:0});
  assert.equal(buildTicketTimeline({...original,key:null},data).items.length,3);
});

test("invalid milestone timestamps are disclosed, duplicate source IDs collapse and latest history is bounded", () => {
  const changes={items:[{id:"invalid",timestamp:"not a date"},...Array.from({length:205},(_,id)=>({id,from:"Backlog",to:"In progress",timestamp:new Date(id*1000).toISOString()}))]};
  changes.items.push({...changes.items[10]});
  const timeline=buildTicketTimeline(card(),{changes});
  assert.equal(timeline.items.length,200);assert.equal(timeline.total,205);assert.equal(timeline.truncated,true);assert.equal(timeline.undated,1);
  assert.equal(timeline.items[0].id,`status:${card().id}:204`);
});

test("timeline renders safe source text, relevant loading/errors and no comment warnings or unread counts", () => {
  const id=card().id;
  const work={loaded:true,accounts:[{provider:"atlassian",lastSyncAt:1,issues:[{key:"DEMO-1",url,title:"Task",assignedToMe:true}]}]};
  const render=entry=>renderWorkboard(work,[{id:"n",product:"jira",read:false,url,title:"Comment notification"}],{mode:"tickets",expanded:new Set([id]),timelines:new Map([[id,entry]])});
  assert.match(render({loading:true}),/활동을 가져오고 있어요/);
  assert.match(render({error:"Blocked"}),/Blocked/);
  assert.match(render({value:{timeline:{items:[]},changes:{unavailable:true}}}),/상태 변경 이력을 가져오지 못했어요/);
  assert.doesNotMatch(render({value:{timeline:{items:[]},comments:{unavailable:true,truncated:true}}}),/댓글을 가져오지|최근 활동 일부|미읽은 알림/);
  const view=render({value:{timeline:{items:[{kind:"status",product:"jira",label:"상태 변경",timestamp:date(10),title:"<img src=x onerror=alert(1)>",actorName:"<script>"}]}}});
  assert.doesNotMatch(view,/<img|<script>/);assert.match(view,/&lt;img/);assert.match(view,/활동 접기/);
});

test("initial activity loading replaces fallback history; refresh keeps cached content without a second skeleton",()=>{
  const id=card().id;
  const work={loaded:true,accounts:[{provider:"atlassian",lastSyncAt:1,issues:[{key:"DEMO-1",url,title:"Task",assignedToMe:true}]},
    {provider:"gitlab",lastSyncAt:1,mergeRequests:[{id:1,iid:1,url:"https://git.example.com/g/p/-/merge_requests/1",linkedKeys:["DEMO-1"],createdAt:date(9)}]}]};
  const render=entry=>renderWorkboard(work,[],{mode:"tickets",expanded:new Set([id]),timelines:new Map([[id,entry]])});
  const initial=render({loading:true});
  assert.match(initial,/timeline-loading/);
  assert.doesNotMatch(initial,/timeline-list|timeline-date|timeline-event|확인할 활동이 없어요/);
  assert.equal((initial.match(/aria-label="활동 접기"/g)||[]).length,1);
  const refresh=render({loading:true,value:{timeline:{items:[{kind:"status",timestamp:date(10),label:"상태 변경",title:"Backlog → In progress"}]}}});
  assert.match(refresh,/Backlog → In progress/);assert.match(refresh,/timeline-refresh spin/);
  assert.doesNotMatch(refresh,/timeline-loading/);
  assert.equal((refresh.match(/aria-label="활동 접기"/g)||[]).length,2);
  const emptyRefresh=render({loading:true,value:{timeline:{items:[]}}});
  assert.doesNotMatch(emptyRefresh,/timeline-loading/);
  assert.match(emptyRefresh,/확인할 활동이 없어요/);
});
