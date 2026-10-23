"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {ContextService}=require("../context-service.cjs");
function fixture(){
 let now=1000,online=true,accounts=[{id:"a",provider:"atlassian",siteHostname:"team.atlassian.net"},{id:"g",provider:"gitlab",baseUrl:"https://git.example.com"}];
 const deadlines=new Map(),calls=[];
 const work={retryAt:id=>deadlines.get(id)||0,deferAccount:(id,error)=>{deadlines.set(id,now+Math.max(error.retryAfterMs||0,60000));},linkContext:()=>({gitlabOrigins:["https://git.example.com"]})};
 const value=key=>({issue:{key,url:`https://team.atlassian.net/browse/${key}`,mergeRequestLinks:[]},description:{text:"Business text",truncated:false},comments:{items:[],total:0,truncated:false,unavailable:false}});
 const providers={context:async(account,key)=>{calls.push(key);return value(key);},work:async()=>({issues:[],mergeRequests:[{id:"mr",title:"Related"}]})};
 const store={accounts:()=>accounts,credentials:id=>({...accounts.find(a=>a.id===id),token:"authentication-secret"})};
 const service=new ContextService(store,providers,work,{isOnline:()=>online,now:()=>now});
 return {service,providers,calls,value,advance:ms=>now+=ms,offline:()=>online=false,remove:id=>accounts=accounts.filter(a=>a.id!==id),add:account=>accounts.push(account),deadlines};
}
test("full context coalesces requests, caches successes and enforces the manual cooldown",async()=>{
 const f=fixture();let finish;f.providers.context=(_account,key)=>{f.calls.push(key);return new Promise(resolve=>finish=()=>resolve(f.value(key)));};
 const a=f.service.get("DEMO-1"),b=f.service.get("DEMO-1");await Promise.resolve();finish();
 assert.deepEqual(await a,await b);assert.equal(f.calls.length,1);
 assert.equal((await f.service.get("DEMO-1")).description.text,"Business text");
 await f.service.get("DEMO-1",{refresh:true});assert.equal(f.calls.length,1);
 f.advance(10000);f.providers.context=async(_account,key)=>{f.calls.push(key);return f.value(key);};
 await f.service.get("DEMO-1",{refresh:true});assert.equal(f.calls.length,2);
 assert.ok(!JSON.stringify(await f.service.get("DEMO-1")).includes("authentication-secret"));
});
test("context honors shared Retry-After for cached and uncached tickets, retaining stale data offline",async()=>{
 const f=fixture();await f.service.get("DEMO-1");f.advance(120000);
 f.providers.context=async()=>{throw Object.assign(new Error("Throttled"),{status:429,retryAfterMs:400000});};
 const stale=await f.service.get("DEMO-1");assert.equal(stale.stale,true);assert.equal(stale.nextRetryAt,521000);
 await assert.rejects(f.service.get("DEMO-2"),/재시도/);
 assert.equal((await f.service.get("DEMO-1",{refresh:true})).description.text,"Business text");
 f.offline();assert.equal((await f.service.get("DEMO-1")).online,false);
 await assert.rejects(f.service.get("DEMO-3"),/오프라인/);
});
test("account disambiguation, removal and bounded cache prevent cross-account reuse",async()=>{
 const f=fixture();f.add({id:"other",provider:"atlassian",siteHostname:"other.atlassian.net"});
 await assert.rejects(f.service.get("DEMO-1"),/하나로/);
 assert.equal((await f.service.get("DEMO-1",{site:"team.atlassian.net"})).accountId,"a");
 await assert.rejects(f.service.get("DEMO-1",{site:"evil.invalid"}),/연결된/);
 await assert.rejects(f.service.get("DEMO-1",{site:"team.atlassian.net",accountId:"other"}),/연결된/);
 f.remove("other");for(let i=2;i<32;i++)await f.service.get(`DEMO-${i}`);
 assert.ok(f.service.entries.size<=25);
 let finish;f.providers.context=()=>new Promise(resolve=>finish=()=>resolve(f.value("DEMO-99")));
 const pending=f.service.get("DEMO-99");await Promise.resolve();f.remove("a");finish();
 await assert.rejects(pending,/제거/);assert.ok(!f.service.entries.has("a:DEMO-99"));
});
test("partial GitLab failure retains earlier MR metadata and reports the failed source",async()=>{
 const f=fixture();await f.service.get("DEMO-1");f.advance(120000);
 f.providers.work=async()=>{throw new Error("GitLab unavailable");};
 const result=await f.service.get("DEMO-1");
 assert.equal(result.work.accounts[1].mergeRequests.length,1);assert.match(result.work.accounts[1].error,/GitLab/);
 f.remove("g");assert.equal((await f.service.get("DEMO-1")).work.accounts.length,1);
});

test("full context limits concurrent ticket fetches while coalescing each ticket",async()=>{
 const f=fixture(),finishes=[];
 f.providers.context=(_account,key)=>new Promise(resolve=>finishes.push(()=>resolve(f.value(key))));
 const tasks=[1,2,3,4].map(id=>f.service.get(`DEMO-${id}`));await Promise.resolve();
 await assert.rejects(f.service.get("DEMO-5"),/조회가 많/);
 for(const finish of finishes)finish();await Promise.all(tasks);assert.equal(f.service.inflight.size,0);
});

test("optional history throttling returns available context while sharing the retry deadline",async()=>{
 const f=fixture();f.providers.context=async(_account,key)=>({...f.value(key),changes:{items:[],unavailable:true,retryAfterMs:90000}});
 const full=await f.service.get('DEMO-1');assert.equal(full.changes.unavailable,true);assert.equal(full.comments.unavailable,false);assert.equal(full.nextRetryAt,91000);
 assert.equal(f.deadlines.get('a'),91000);
 await assert.rejects(f.service.get('DEMO-2'),/再|재시도/);
 assert.equal((await f.service.get('DEMO-1')).nextRetryAt,91000);
});
