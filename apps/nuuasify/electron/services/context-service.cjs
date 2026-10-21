"use strict";

class ContextService {
  constructor(store, providers, workService, {isOnline=()=>true, now=()=>Date.now()}={}) {
    Object.assign(this,{store,providers,workService,isOnline,now});
    this.entries=new Map(); this.inflight=new Map();
  }
  account({site,accountId}) {
    const matches=this.store.accounts().filter(a=>a.provider==="atlassian" && (!site || a.siteHostname?.toLowerCase()===site) && (!accountId || a.id===accountId));
    if (!matches.length) throw new Error("조건에 맞는 연결된 Jira 계정이 없어요. 계정 연결과 --site/--account를 확인해 주세요.");
    if (matches.length>1) throw new Error("Jira 계정을 하나로 선택해 주세요. --site HOST 또는 --account ID를 사용하세요.");
    return matches[0];
  }
  async get(key, options={}) {
    if (!/^[A-Z][A-Z0-9_]{0,49}-\d{1,15}$/.test(key)) throw new Error("올바른 티켓 키를 지정해 주세요.");
    const account=this.account(options), id=`${account.id}:${key}`;
    if (this.inflight.has(id)) return this.inflight.get(id);
    for (const [cacheId,entry] of this.entries) if (!this.store.accounts().some(a=>a.id===entry.accountId)) this.entries.delete(cacheId);
    const entry=this.entries.get(id) || {accountId:account.id,value:null,at:null,nextRetryAt:0,failures:0};
    const retryAt=Math.max(entry.nextRetryAt,this.workService.retryAt(account.id));
    const cached=(error,nextRetryAt=0)=>({...entry.value,work:{...entry.value.work,online:this.isOnline(),accounts:entry.value.work.accounts.filter(a=>this.store.accounts().some(active=>active.id===a.accountId))},online:this.isOnline(),stale:Boolean(error),error:error || null,nextRetryAt:nextRetryAt || null});
    if (!this.isOnline() || this.now()<retryAt) {
      const message=!this.isOnline()?"오프라인이에요. 연결 후 다시 조회해 주세요.":"서버 재시도 대기 중이에요. 잠시 후 다시 확인해 주세요.";
      if (entry.value) return cached(message,retryAt);
      throw new Error(message);
    }
    const minAge=options.refresh?10000:120000;
    if (entry.at!==null && this.now()-entry.at<minAge) {
      if (entry.value) return cached(entry.error,entry.nextRetryAt);
      throw new Error(entry.error || "최근 요청이 진행 중이에요. 잠시 후 다시 확인해 주세요.");
    }
    if (this.inflight.size>=4) throw new Error("상세 조회가 많아요. 진행 중인 조회가 끝나면 다시 요청해 주세요.");
    this.entries.delete(id);this.entries.set(id,entry);
    for (const cacheId of this.entries.keys()) if (this.entries.size>25 && !this.inflight.has(cacheId) && cacheId!==id) this.entries.delete(cacheId);
    const task=Promise.resolve().then(async()=>{
      try {
        const origins=this.workService.linkContext().gitlabOrigins;
        const full=await this.providers.context(this.store.credentials(account.id),key,{gitlabOrigins:origins});
        const accounts=[{accountId:account.id,provider:"atlassian",name:account.name,lastSyncAt:this.now(),issues:[full.issue],mergeRequests:[],error:null}];
        const references=(full.issue.mergeRequestLinks || []).map(link=>({...link,issueUrl:full.issue.url,key:full.issue.key}));
        for (const gitlab of this.store.accounts().filter(a=>a.provider==="gitlab")) {
          const previous=entry.value?.work.accounts.find(a=>a.accountId===gitlab.id);
          try {
            if (this.now()<this.workService.retryAt(gitlab.id)) throw new Error("GitLab 서버 재시도 대기 중이에요.");
            const result=await this.providers.work(this.store.credentials(gitlab.id),[key],{gitlabOrigins:origins,references,onlyLinked:true});
            accounts.push({...result,accountId:gitlab.id,provider:"gitlab",name:gitlab.name,lastSyncAt:this.now(),error:null});
          } catch(cause) {
            if (cause.status===429 || cause.status>=500) this.workService.deferAccount(gitlab.id,cause);
            accounts.push({...previous,accountId:gitlab.id,provider:"gitlab",name:gitlab.name,issues:[],mergeRequests:previous?.mergeRequests || [],error:cause.message,nextRetryAt:this.workService.retryAt(gitlab.id)||null});
          }
        }
        if (!this.store.accounts().some(a=>a.id===account.id)) throw new Error("조회 중 계정이 제거됐어요.");
        entry.value={work:{loaded:true,online:true,accounts},description:full.description,comments:full.comments,changes:full.changes,fetchedAt:this.now(),accountId:account.id};
        entry.failures=0;entry.nextRetryAt=full.changes?.retryAfterMs ? this.now()+full.changes.retryAfterMs : 0;entry.error=null;
        if (entry.nextRetryAt) this.workService.deferAccount(account.id,{retryAfterMs:full.changes.retryAfterMs});
        return cached(null,entry.nextRetryAt);
      } catch(cause) {
        if (!this.store.accounts().some(a=>a.id===account.id)) {this.entries.delete(id);throw cause;}
        entry.failures++;entry.error=cause.message;
        entry.nextRetryAt=this.now()+Math.max(Number.isFinite(cause.retryAfterMs)?cause.retryAfterMs:0,Math.min(60000*2**Math.min(entry.failures-1,3),300000));
        if (cause.status===429 || cause.status>=500) this.workService.deferAccount(account.id,cause);
        if (entry.value) return cached(cause.message,entry.nextRetryAt);
        throw cause;
      } finally {entry.at=this.now();this.inflight.delete(id);}
    });
    this.inflight.set(id,task);
    return task;
  }
}
module.exports={ContextService};
