'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {loadConfig}=require('../lib/config');
const {sha256}=require('../lib/auth');
const {matchesAd,createDeliveriesForAnalyzed,isQuiet}=require('../lib/telegram');
const {runMiniAnalyzer}=require('../lib/mini-analyzer');
test('config is Unlimited 12h only',()=>{const c=loadConfig({});assert.equal(c.refreshIntervalMinutes,720);assert.equal(c.telegramDailyQuota,5);});
test('worker token hash stable',()=>assert.equal(sha256('x').length,64));
test('keyword notable and page exact matching',()=>{
 const target={kind:'keyword',keyword_display:'áo mưa',country:'VN'};
 assert.equal(matchesAd({text:'Áo mưa đẹp',countries_lower:['vn'],duplicate_group_size:2,creative_rank:0},{filters_snapshot:{only_notable:true}},target),true);
 assert.equal(matchesAd({text:'Áo mưa đẹp',countries_lower:['vn'],duplicate_group_size:1,score:0,creative_rank:0},{filters_snapshot:{only_notable:true}},target),false);
 assert.equal(matchesAd({page_name:'Shop A',page_id:'123',countries_lower:['vn'],creative_rank:0},{filters_snapshot:{only_notable:false}},{kind:'page',page_id:'123',page_name_display:'Shop A',country:'VN'}),true);
});
test('baseline suppresses old ads and creates pending new',async()=>{
 const posts=[];const sb={get:async()=>[{id:'s1',user_id:'u1',source_type:'alert_follow',source_id:'f1',baseline_at:'2026-12-25T00:00:00Z',filters_snapshot:{only_notable:false},crawl_targets:{kind:'page',page_name_display:'Shop',country:'VN'}}],post:async(p,row)=>{posts.push(row);return [row];}};
 let r=await createDeliveriesForAnalyzed({sb,event:{target_id:'t1'},ad:{ad_archive_id:'1',page_name:'Shop',first_seen:Date.parse('2026-12-24T00:00:00Z'),countries_lower:['vn'],creative_rank:0}});
 assert.equal(r.suppressed,1);assert.equal(posts[0].status,'suppressed_baseline');
 r=await createDeliveriesForAnalyzed({sb,event:{target_id:'t1'},ad:{ad_archive_id:'2',page_name:'Shop',first_seen:Date.parse('2026-12-25T01:00:00Z'),countries_lower:['vn'],creative_rank:0}});
 assert.equal(r.created,1);
});
test('quiet hours Vietnam',()=>{assert.equal(isQuiet(new Date('2026-12-25T17:00:00Z')),true);assert.equal(isQuiet(new Date('2026-12-25T03:00:00Z')),false);});
test('mini analyzer claims, upserts and callbacks',async()=>{
 let patch=0;const sb={get:async()=>[{id:'e1',ad_archive_id:'1',attempts:0,available_at:new Date().toISOString()}],patch:async()=>{patch++;return [{id:'e1',ad_archive_id:'1',target_id:'t1'}];}};
 const rawCol={find:()=>({toArray:async()=>[{ad_archive_id:'1',text:'x'}]})};let bulk=null;const analyzedCol={bulkWrite:async ops=>{bulk=ops;}};
 let cb=0;const r=await runMiniAnalyzer({sb,rawCol,analyzedCol,analyzeFn:ads=>ads.map(a=>({...a,score:1})),now:new Date('2026-12-25T03:00:00Z'),onAnalyzed:async()=>cb++});
 assert.equal(r.processed,1);assert.equal(bulk.length,1);assert.equal(cb,1);
});
