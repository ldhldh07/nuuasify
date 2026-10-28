"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProviders } = require("../providers.cjs");
const { documentLinks, issueKeys } = require("../work-providers.cjs");
const jira = { id: "a", provider: "atlassian", baseUrl: "https://home.atlassian.com", siteCloudId: "cloud", siteHostname: "team.atlassian.net", userId: "me", username: "person@example.com", token: "synthetic-secret" };

test("Jira uses scoped-token gateway, constrained keys and cursor pagination without requesting extra user scopes", async () => {
  const calls = [];
  const providers = createProviders(async (url, options) => {
    if (url.pathname.endsWith("/field")) return new Response(JSON.stringify([
      { id: "customfield_123", name: "cc.참조자", schema: { type: "array", items: "user" } },
      { id: "customfield_456", name: "참조 문서", schema: { type: "string" } },
    ]));
    calls.push({ url, options });
    assert.equal(url.origin, "https://api.atlassian.com");
    assert.match(url.pathname, /^\/ex\/jira\/cloud\/rest\/api\/3\/search\/jql$/);
    assert.ok(!url.searchParams.get("jql").includes("injection"));
    assert.ok(url.searchParams.get("fields").includes("customfield_123"));
    assert.ok(url.searchParams.get("fields").split(",").includes("parent"));
    assert.ok(!url.searchParams.get("fields").includes("customfield_456"));
    return new Response(JSON.stringify({ issues: [{ id: calls.length, key: `DEMO-${calls.length}`, fields: { summary: "Task", parent: calls.length === 1 ? {key:"DEMO-10",self:"https://evil.invalid/issue",fields:{summary:"Parent",token:"parent-private"}} : {key:"DEMO-2"}, assignee: { accountId: "me" }, reporter: { accountId: calls.length === 2 ? "me" : "other" }, customfield_123: calls.length === 1 ? [{ accountId: "me" }] : null, watches: { isWatching: calls.length === 2 }, status: { name: "In progress", statusCategory: { key: "indeterminate" } } } }], isLast: calls.length === 2, nextPageToken: calls.length === 1 ? "next" : undefined }));
  });
  const result = await providers.work(jira, ["DEMO-42", "DEMO-42", "injection) OR text ~ secret"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get("nextPageToken"), "next");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(result.issues.length, 2);
  assert.equal(result.issues[0].assignedToMe, true);
  assert.equal(result.issues[0].referencedByMe, true);
  assert.equal(result.issues[0].reportedByMe, false);
  assert.equal(result.issues[0].watching, false);
  assert.equal(result.issues[1].referencedByMe, false);
  assert.equal(result.issues[1].reportedByMe, true);
  assert.equal(result.issues[1].watching, true);
  assert.equal(result.issues[0].url, "https://team.atlassian.net/browse/DEMO-1");
  assert.deepEqual(result.issues[0].parent, {key:"DEMO-10",title:"Parent",url:"https://team.atlassian.net/browse/DEMO-10"});
  assert.equal(result.issues[1].parent, null);
  assert.doesNotMatch(JSON.stringify(result), /parent-private|evil\.invalid/);
  assert.ok(!JSON.stringify(result).includes(jira.token));
});
test("restricted reference field discovery remains explicitly unknown without blocking ordinary ticket roles", async () => {
  const providers = createProviders(async url => url.pathname.endsWith("/field")
    ? new Response("{}", { status: 403, headers: { "Content-Type": "application/json" } })
    : new Response(JSON.stringify({ isLast: true, issues: [{ id: 1, key: "DEMO-1", fields: { reporter: { accountId: "me" }, watches: { isWatching: true } } }] })));
  const issue = (await providers.work(jira)).issues[0];
  assert.equal(issue.referenceKnown, false);assert.equal(issue.reportedByMe, true);assert.equal(issue.referencedByMe, false);
});
test("ADF links accept only real HTTPS Figma/Confluence hosts and exact issue keys", () => {
  const link = url => ({ type: "inlineCard", attrs: { url } });
  assert.deepEqual(documentLinks({ content: [link("javascript:alert(1)"), link("https://figma.com.evil.invalid/design/x"), link("https://user:pass@figma.com/design/x"), link("https://www.figma.com/design/a"), link("https://team.atlassian.net/wiki/a"), link("https://team.atlassian.net/browse/DEMO-1")] }).map(item => item.kind), ["document", "design"]);
  assert.deepEqual(issueKeys("[demo-12] feature/DEMO-123 xDEMO-2 DEMO-12"), ["DEMO-12", "DEMO-123", "XDEMO-2"]);
});
test("GitLab reviewer account state is never mistaken for review state, and review queries supplement capped global lists", async () => {
  const mr = { id: 1, iid: 7, project_id: 9, title: "[DEMO-42] Task", source_branch: "feature/DEMO-42", web_url: "https://git.example.com/team/app/-/merge_requests/7", reviewers: [{ id: 10, state: "active" }], author: { id: 20,name:"Author" },created_at:"2026-10-20T10:00:00Z",merged_at:null };
  const paths = [];
  const providers = createProviders(async url => {
    paths.push(url.pathname + url.search);
    const result = url.pathname.endsWith("/reviewers") ? [{ user: { id: 10 }, state: "reviewed" }]
      : url.pathname.endsWith("/7") ? { ...mr, head_pipeline: { status: "success", web_url: "https://git.example.com/pipelines/1" } } : [mr];
    return new Response(JSON.stringify(result));
  });
  const result = await providers.work({ id: "g", provider: "gitlab", baseUrl: "https://git.example.com", userId: "10", token: "synthetic" }, ["DEMO-42"]);
  assert.equal(result.mergeRequests.length, 1);
  assert.equal(result.mergeRequests[0].reviewState, "reviewed");
  assert.equal(result.mergeRequests[0].pipelineStatus, "success");
  assert.equal(result.mergeRequests[0].createdAt,mr.created_at);assert.equal(result.mergeRequests[0].authorName,"Author");assert.equal(result.mergeRequests[0].mergedAt,"");
  assert.deepEqual(result.mergeRequests[0].linkedKeys, ["DEMO-42"]);
  assert.ok(paths.some(path => path.includes("reviewer_id=10")));
});
test("unsupported review details remain unknown while throttling is propagated", async () => {
  let throttled = false;
  const mr = { id: 1, iid: 1, project_id: 1, reviewers: [{ id: 10 }] };
  const providers = createProviders(async url => url.pathname.endsWith("/reviewers")
    ? new Response("{}", { status: throttled ? 429 : 404, headers: { "Retry-After": "45" } })
    : new Response(JSON.stringify(url.pathname.endsWith("/1") ? mr : [mr])));
  const account = { id: "g", provider: "gitlab", baseUrl: "https://git.example.com", userId: "10", token: "synthetic" };
  assert.equal((await providers.work(account)).mergeRequests[0].reviewState, "unknown");
  throttled = true;
  await assert.rejects(providers.work(account), error => error.status === 429 && error.retryAfterMs === 45000);
});

test("Jira comments paginate newest-first, collect only connected MR URLs with source, and keep permissions partial", async () => {
  const calls = [];
  const url = "https://git.example.com/group/web/-/merge_requests/8";
  const providers = createProviders(async endpoint => {
    calls.push(endpoint);
    if (endpoint.pathname.endsWith('/field')) return new Response('[]');
    if (endpoint.pathname.endsWith('/search/jql')) return new Response(JSON.stringify({issues:[{id:1,key:'DEMO-1',fields:{}},{id:2,key:'DEMO-2',fields:{}}]}));
    if (endpoint.pathname.includes('DEMO-2/comment')) return new Response('{}',{status:403,headers:{'Content-Type':'application/json'}});
    const second = endpoint.searchParams.get('startAt') === '1';
    return new Response(JSON.stringify({total:2,comments:[{id:second?'22':'21',body:{content:[{text:second?'No link':url}]} }]}));
  });
  const result = await providers.work(jira,[],{gitlabOrigins:['https://git.example.com']});
  assert.equal(result.issues[0].mergeRequestLinks[0].source,'comment');
  assert.equal(result.issues[0].mergeRequestLinks[0].commentUrl,'https://team.atlassian.net/browse/DEMO-1?focusedCommentId=21');
  assert.equal(result.commentsUnavailable,true);
  assert.equal(result.commentsLimited,false);
  assert.ok(calls.some(url=>url.searchParams.get('orderBy')==='-created' && url.searchParams.get('startAt')==='1'));
});
test("GitLab discovers exact historical ticket matches and explicit comment links without sending credentials to other origins", async () => {
  const base = 'https://git.example.com';
  const url = base+'/team/web/-/merge_requests/7';
  const rows = [{id:1,iid:7,project_id:9,title:'Unrelated title',web_url:url,state:'merged',reviewers:[{id:10}]},
    {id:2,iid:8,project_id:9,title:'DEMO-1 historical fix',web_url:base+'/team/web/-/merge_requests/8',state:'closed'},
    {id:3,iid:9,project_id:9,title:'DEMO-12 mismatch',web_url:base+'/team/web/-/merge_requests/9',state:'merged'}];
  const calls=[];
  const providers=createProviders(async endpoint=>{
    calls.push(endpoint);assert.equal(endpoint.origin,base);
    if(endpoint.searchParams.has('search'))return new Response(JSON.stringify(rows.slice(1)));
    if(endpoint.pathname.includes('/projects/'))return new Response(JSON.stringify(endpoint.pathname.endsWith('/7')?rows[0]:rows[1]));
    return new Response('[]');
  });
  const result=await providers.work({id:'g',provider:'gitlab',baseUrl:base,userId:'10',token:'synthetic'},['DEMO-1'],{references:[{url,issueUrl:'https://team.atlassian.net/browse/DEMO-1'},{url:'https://evil.invalid/team/web/-/merge_requests/7',issueUrl:'https://team.atlassian.net/browse/DEMO-1'}]});
  assert.equal(result.mergeRequests.length,2);
  assert.deepEqual(result.mergeRequests.find(mr=>mr.iid===7).linkedIssues,['https://team.atlassian.net/browse/DEMO-1']);
  assert.equal(result.mergeRequests.find(mr=>mr.iid===8).state,'closed');
  assert.ok(!calls.some(url=>url.pathname.endsWith('/reviewers')));
  assert.ok(calls.some(url=>url.pathname.includes('team%2Fweb')));
});
test("comment throttling uses existing backoff and comment result caps are disclosed", async () => {
  let limited=false;
  const providers=createProviders(async url=>{
    if(url.pathname.endsWith('/field'))return new Response('[]');
    if(url.pathname.endsWith('/search/jql'))return new Response(JSON.stringify({issues:[{id:1,key:'DEMO-1',fields:{}}]}));
    return limited ? new Response('{}',{status:429,headers:{'Retry-After':'45'}}) : new Response(JSON.stringify({total:1000,comments:[{id:1,body:{}}]}));
  });
  assert.equal((await providers.work(jira,[],{gitlabOrigins:['https://git.example.com']})).commentsLimited,true);
  limited=true;await assert.rejects(providers.work(jira,[],{gitlabOrigins:['https://git.example.com']}),error=>error.retryAfterMs===45000);
});

test("full context reads an arbitrary issue and latest comments through the Jira gateway with bounded plain text",async()=>{
 const urls=[];
 const providers=createProviders(async url=>{
  urls.push(url);assert.equal(url.origin,"https://api.atlassian.com");
  if(url.pathname.endsWith('/field'))return new Response('[]');
  if(url.pathname.endsWith('/comment'))return new Response(JSON.stringify({total:70,comments:[{id:"9",author:{displayName:"Test",token:"nested-private"},body:{type:"doc",content:[{type:"text",text:"Context comment https://git.example.com/team/web/-/merge_requests/7"}]}}]}));
  return new Response(JSON.stringify({id:42,key:"DEMO-42",fields:{summary:"Outside cached list",parent:{key:"DEMO-10",fields:{summary:"Parent"}},description:{type:"doc",content:[{type:"text",text:"x".repeat(25000)},{type:"inlineCard",attrs:{url:"https://www.figma.com/design/synthetic"}}]}}}));
 });
 const full=await providers.context(jira,"DEMO-42",{gitlabOrigins:["https://git.example.com"]});
 assert.equal(full.issue.key,"DEMO-42");assert.equal(full.issue.parent.key,"DEMO-10");assert.ok(urls.find(url=>url.pathname.endsWith("/DEMO-42")).searchParams.get("fields").split(",").includes("parent"));assert.equal(full.description.text.length,20000);assert.equal(full.description.truncated,true);
 assert.equal(full.comments.items[0].authorName,"Test");assert.equal(full.comments.truncated,true);
 assert.equal(full.issue.mergeRequestLinks[0].iid,7);assert.equal(full.issue.links[0].kind,"design");
 assert.equal(urls.find(url=>url.pathname.endsWith('/comment')).searchParams.get('maxResults'),'50');
 assert.ok(!JSON.stringify(full).includes("nested-private"));
 await assert.rejects(providers.context(jira,"DEMO-1/../../"),/티켓 키/);
});
test("comment permissions are partial, while full-context rate limits propagate",async()=>{
 let throttle=false;
 const providers=createProviders(async url=>url.pathname.endsWith('/field')?new Response('[]'):url.pathname.endsWith('/comment')?new Response('{}',{status:throttle?429:403,headers:{'Content-Type':'application/json','Retry-After':'90'}}):new Response(JSON.stringify({id:1,key:'DEMO-1',fields:{}})));
 assert.equal((await providers.context(jira,'DEMO-1')).comments.unavailable,true);
 throttle=true;await assert.rejects(providers.context(jira,'DEMO-1'),cause=>cause.status===429 && cause.retryAfterMs===90000);
});

test("changelog reads a bounded latest window and includes only status history with public author data",async()=>{
 const calls=[];
 const providers=createProviders(async endpoint=>{
  if(endpoint.pathname.endsWith('/field'))return new Response('[]');
  if(endpoint.pathname.endsWith('/comment'))return new Response(JSON.stringify({comments:[],total:0}));
  if(endpoint.pathname.endsWith('/changelog')){
   calls.push(endpoint);
   const newest=endpoint.searchParams.get('startAt')==='220';
   return new Response(JSON.stringify({total:250,maxResults:30,isLast:newest,values:[{id:newest?'latest':'old',created:'2026-10-20T10:00:00Z',author:{displayName:'Person',token:'private'},items:[{fieldId:'status',fromString:'Open',toString:'Done'},{fieldId:'summary',toString:'Not a status'}]}]}));
  }
  return new Response(JSON.stringify({id:1,key:'DEMO-1',fields:{}}));
 });
 const full=await providers.context(jira,'DEMO-1');
 assert.deepEqual(calls.map(endpoint=>endpoint.searchParams.get('startAt')),['0','220']);
 assert.equal(full.changes.items.length,1);assert.equal(full.changes.items[0].id,'latest:0');assert.equal(full.changes.items[0].to,'Done');assert.equal(full.changes.truncated,true);
 assert.doesNotMatch(JSON.stringify(full),/private|Not a status/);
});
test("optional changelog permissions and throttling keep comments available and report retry deadlines",async()=>{
 let status=403;
 const providers=createProviders(async endpoint=>{
  if(endpoint.pathname.endsWith('/field'))return new Response('[]');
  if(endpoint.pathname.endsWith('/comment'))return new Response(JSON.stringify({comments:[{id:1,created:'2026-10-20T10:00:00Z',body:'Comment survives'}],total:1}));
  if(endpoint.pathname.endsWith('/changelog'))return new Response('{}',{status,headers:{'Content-Type':'application/json','Retry-After':'90'}});
  return new Response(JSON.stringify({id:1,key:'DEMO-1',fields:{}}));
 });
 assert.equal((await providers.context(jira,'DEMO-1')).changes.unavailable,true);
 status=429;const full=await providers.context(jira,'DEMO-1');
 assert.equal(full.changes.retryAfterMs,90000);assert.equal(full.comments.items[0].text,'Comment survives');
});

test("Jira parent metadata triggers bounded child lookup without adding assigned cards", async () => {
  const providers = createProviders(async url => {
    if (url.pathname.endsWith('/field')) return Response.json([]);
    assert.match(url.searchParams.get('fields'), /parent/);
    if (url.searchParams.get('jql').startsWith('parent IN')) return Response.json({isLast:true,issues:[{key:'DEMO-2',fields:{parent:{key:'DEMO-1'},summary:'Child',assignee:{displayName:'Other'}}}]});
    assert.match(url.searchParams.get('fields'), /subtasks/);
    return Response.json({isLast:true,issues:[{key:'DEMO-1',fields:{summary:'Parent',subtasks:[{key:'DEMO-2'}]}}]});
  });
  const result = await providers.work(jira);
  assert.equal(result.issues.length,1);
  assert.equal(result.issues[0].children.items[0].key,'DEMO-2');
});

test("Jira deployment field is discovered by name and read for list and context", async () => {
  const { createWorkProvider } = require("../work-providers.cjs");
  const work = createWorkProvider(async (_account, path) => {
    if (path.endsWith("/field")) return [{ id: "customfield_987", name: "배포상태", schema: { type: "option" } }];
    if (path.includes("/comment?")) return { comments: [], total: 0 };
    if (path.includes("/changelog?")) return { values: [], total: 0 };
    assert.ok(new URL(path, "https://api.atlassian.com").searchParams.get("fields").split(",").includes("customfield_987"));
    const row = { id: "1", key: "DEMO-1", fields: { status: { name: "진행중", statusCategory: { key: "indeterminate" } }, customfield_987: { value: "Dev 배포" } } };
    return path.includes("/search/jql?") ? { issues: [row], isLast: true } : row;
  });
  for (const issue of [(await work(jira)).issues[0], (await work.context(jira, "DEMO-1")).issue]) {
    assert.equal(issue.deploymentStatus, "Dev 배포");
    assert.equal(issue.status, "진행중");
  }
});
