'use strict';
const {loadConfig,requireServerConfig}=require('./lib/config');
const {authenticateWorker,isAdmin,sha256}=require('./lib/auth');
const {ingestBatch,getJobForLease,httpError}=require('./lib/ingest');
const {runMiniAnalyzer}=require('./lib/mini-analyzer');
const {createDeliveriesForAnalyzed,sendPendingDigests,runSafetyMatcher}=require('./lib/telegram');
const {collectMetrics}=require('./lib/metrics');

function mapClaimedJob(row){
 if(!row)return null;
 const t=row.target||row.crawl_targets||row;
 return {
  id:row.id||row.job_id,job_id:row.id||row.job_id,target_id:row.target_id||t.id,
  type:t.kind||row.kind,keyword:t.keyword_display||row.keyword_display||null,
  page_id:t.page_id||row.page_id||null,page_name:t.page_name_display||row.page_name_display||null,
  country:t.country||row.country||'VN',lease_token:row.lease_token||null,
  lease_expires_at:row.lease_expires_at||null,checkpoint:row.checkpoint||{},
  attempt:row.attempt||1,created_at:row.created_at||null,sla_hours:12,
 };
}
function createApp(deps){
 const express=require('express');const app=express();app.use(express.json({limit:'5mb'}));
 const {config,sb,adsCol,observationsCol,analyzedCol,esClient,thumbWorker}=deps;
 const wrap=fn=>(req,res)=>Promise.resolve(fn(req,res)).catch(e=>{console.error('[demand-api]',e.code||'',e.message);res.status(e.status||500).json({ok:false,error:e.code||'internal_error'});});
 app.get('/health',(req,res)=>res.json({ok:true,enabled:config.enabled,sla_hours:12,thumb:thumbWorker?.stats?.()||null}));
 app.get('/internal/demand/metrics',wrap(async(req,res)=>{if(!isAdmin(req,config.adminToken))throw httpError(403,'forbidden');res.json(await collectMetrics(sb));}));
 app.post('/internal/demand/claim',wrap(async(req,res)=>{
   if(!config.enabled)return res.json({job:null,disabled:true});
   const worker=await authenticateWorker(sb,req,'crawl:claim');if(!worker)throw httpError(401,'unauthorized');
   const rows=await sb.rpc('claim_crawl_jobs',{p_worker_id:worker.id,p_max_jobs:1,p_lease_seconds:config.leaseSeconds});
   const row=Array.isArray(rows)?rows[0]:rows;
   await sb.patch(`/rest/v1/crawl_workers?id=eq.${worker.id}`,{last_heartbeat_at:new Date().toISOString()}).catch(()=>{});
   res.json({job:mapClaimedJob(row)});
 }));
 app.post('/internal/demand/jobs/:id/heartbeat',wrap(async(req,res)=>{
   const worker=await authenticateWorker(sb,req,'crawl:claim');if(!worker)throw httpError(401,'unauthorized');
   const out=await sb.rpc('heartbeat_crawl_job',{p_job_id:req.params.id,p_worker_id:worker.id,p_lease_token:req.body?.lease_token||'',p_lease_seconds:config.leaseSeconds,p_checkpoint:{...(req.body?.checkpoint||{}),profile_id:req.body?.profile_id||null}});
   res.json({ok:true,result:out});
 }));
 app.post('/internal/demand/jobs/:id/batches',wrap(async(req,res)=>{
   const worker=await authenticateWorker(sb,req,'crawl:ingest');if(!worker)throw httpError(401,'unauthorized');
   const job=await getJobForLease(sb,req.params.id,worker.id,req.body?.lease_token||'');
   const result=await ingestBatch({sb,adsCol,observationsCol,thumbWorker,job,worker,batchNo:req.body?.seq??req.body?.batch_no,idempotencyKey:req.headers['idempotency-key']||req.body?.batch_id||req.body?.idempotency_key,ads:req.body?.ads||[]});
   res.json({ok:true,...result});
 }));
 app.post('/internal/demand/jobs/:id/complete',wrap(async(req,res)=>{
   const worker=await authenticateWorker(sb,req,'crawl:complete');if(!worker)throw httpError(401,'unauthorized');
   const statusMap={completed:'succeeded',succeeded:'succeeded',partial:'partial',blocked:'retry',failed:'retry'};
   const out=await sb.rpc('complete_crawl_job',{p_job_id:req.params.id,p_worker_id:worker.id,p_lease_token:req.body?.lease_token||'',p_status:statusMap[req.body?.status]||'failed',p_stats:req.body?.stats||{},p_checkpoint:{...(req.body?.checkpoint||{}),profile_id:req.body?.profile_id||null},p_error_code:req.body?.error_code||null,p_error_detail:req.body?.error_message||null,p_retry_after_seconds:req.body?.retry_after_seconds||null});
   res.json({ok:true,result:out});
 }));
 return app;
}
async function start(){
 const config=requireServerConfig(loadConfig());
 const {createSupabaseClient}=require('./lib/supabase');
 const sb=createSupabaseClient({url:config.supabaseUrl,serviceRoleKey:config.supabaseServiceRoleKey});
 const {MongoClient}=require('mongodb');const mongo=new MongoClient(config.mongoUri);await mongo.connect();
 const rawDb=mongo.db(config.mongoDb),analyzerDb=mongo.db(config.analyzerDb);
 const adsCol=rawDb.collection('ads'),observationsCol=rawDb.collection('crawl_observations'),analyzedCol=analyzerDb.collection('analyzed_ads');
 await observationsCol.createIndex({job_id:1,ad_archive_id:1},{unique:true}).catch(()=>{});
 await observationsCol.createIndex({observed_at:1},{expireAfterSeconds:90*86400}).catch(()=>{});
 let esClient=null;if(config.elasticsearchUrl){const {Client}=require('@elastic/elasticsearch');esClient=new Client({node:config.elasticsearchUrl});}
 const {createThumbWorker}=require('../agent-api/lib/thumb-worker');const thumbWorker=createThumbWorker({adsCol});
 const app=createApp({config,sb,adsCol,observationsCol,analyzedCol,esClient,thumbWorker});
 const server=app.listen(config.port,()=>console.log(`[demand-api] listening ${config.port} enabled=${config.enabled}`));
 const timers=[];
 if(config.enabled&&config.runLoops){
   const {syncDemand}=require('./lib/demand-sync');const {runSchedulerOnce}=require('./lib/scheduler');
   const loop=(name,fn,ms)=>{const run=()=>Promise.resolve(fn()).catch(e=>console.error(`[${name}]`,e.message));run();timers.push(setInterval(run,ms));};
   loop('demand-sync',()=>syncDemand(sb),config.syncIntervalMs);
   loop('demand-scheduler',()=>runSchedulerOnce(sb),config.schedulerIntervalMs);
   loop('mini-analyzer',()=>runMiniAnalyzer({sb,rawCol:adsCol,analyzedCol,esClient,pauseDuringFull:config.pauseMiniDuringFull,onAnalyzed:({event,ad})=>createDeliveriesForAnalyzed({sb,event,ad})}),config.miniIntervalMs);
   if(config.telegramBotToken)loop('telegram-digest',()=>sendPendingDigests({sb,botToken:config.telegramBotToken,dailyQuota:config.telegramDailyQuota,quietStartHour:config.quietStartHour,quietEndHour:config.quietEndHour}),config.matcherIntervalMs);
   loop('alert-safety',()=>runSafetyMatcher({sb,analyzedCol,sinceMs:Date.now()-36*3600000}),6*3600000);
 }
 const shutdown=async()=>{timers.forEach(clearInterval);server.close();await mongo.close().catch(()=>{});};
 process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
 return {server,shutdown};
}
if(require.main===module)start().catch(e=>{console.error('[demand-api] fatal',e.message);process.exitCode=1;});
module.exports={createApp,mapClaimedJob,start};
