'use strict';
const crypto=require('crypto');
const {validateIngestBatch,buildRawDoc}=require('../../agent-api/lib/validate');
const {sha256}=require('./auth');
function canonicalHash(value){return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');}
function httpError(status,code,message){const e=new Error(message||code);e.status=status;e.code=code;return e;}
async function getJobForLease(sb,jobId,workerId,leaseToken){
 const rows=await sb.get(`/rest/v1/crawl_jobs?select=*,crawl_targets(*)&id=eq.${encodeURIComponent(jobId)}&limit=1`);
 const job=Array.isArray(rows)?rows[0]:null;
 if(!job)throw httpError(404,'job_not_found');
 if(job.lease_owner!==workerId||job.lease_token_hash!==sha256(leaseToken||''))throw httpError(403,'lease_mismatch');
 if(!['leased','running'].includes(job.status))throw httpError(409,'job_not_running');
 if(job.lease_expires_at&&Date.parse(job.lease_expires_at)<=Date.now())throw httpError(409,'lease_expired');
 return job;
}
async function ingestBatch({sb,adsCol,observationsCol,thumbWorker,job,worker,batchNo,idempotencyKey,ads,now=Date.now()}){
 if(!Number.isInteger(batchNo)||batchNo<0)throw httpError(400,'bad_batch_no');
 if(!idempotencyKey||String(idempotencyKey).length>200)throw httpError(400,'bad_idempotency_key');
 const payloadHash=canonicalHash(ads);
 const existingRows=await sb.get(`/rest/v1/crawl_ingest_batches?select=*&idempotency_key=eq.${encodeURIComponent(idempotencyKey)}&limit=1`);
 const existing=Array.isArray(existingRows)?existingRows[0]:null;
 if(existing){
   if(existing.payload_hash!==payloadHash||existing.job_id!==job.id)throw httpError(409,'idempotency_conflict');
   return {duplicate:true,accepted:existing.accepted_count,new:existing.new_count,updated:existing.updated_count,rejected:existing.rejected_count};
 }
 const v=validateIngestBatch({ads},now);
 if(!v.ok&&v.ads.length===0){
   await sb.post('/rest/v1/crawl_ingest_batches',{job_id:job.id,worker_id:worker.id,batch_no:batchNo,idempotency_key:idempotencyKey,payload_hash:payloadHash,ads_count:Array.isArray(ads)?ads.length:0,accepted_count:0,new_count:0,updated_count:0,rejected_count:Array.isArray(ads)?ads.length:0,status:'rejected',error_code:'validation_failed',processed_at:new Date(now).toISOString()});
   return {duplicate:false,accepted:0,new:0,updated:0,rejected:Array.isArray(ads)?ads.length:0,errors:v.errors.slice(0,10)};
 }
 const target=job.crawl_targets||{};
 const keyword=target.kind==='keyword'?target.keyword_display:null;
 let inserted=0,updated=0;const eventRows=[];
 for(const ad of v.ads){
   const found=await adsCol.findOne({ad_archive_id:ad.ad_archive_id},{projection:{ad_archive_id:1,thumbnail_r2:1,source:1}});
   let isNew=false;
   if(!found){
     const doc=buildRawDoc(ad,{keyword,now});
     doc.source='demand_crawler';
     doc.countries_lower=target.country?[String(target.country).toLowerCase()]:[];
     doc.demand_target_key=target.target_key||null;
     try{await adsCol.insertOne(doc);inserted++;isNew=true;if(thumbWorker)thumbWorker.enqueue(ad);}
     catch(err){if(err.code!==11000)throw err;await adsCol.updateOne({ad_archive_id:ad.ad_archive_id},{$max:{last_seen:now}});updated++;}
   }else{
     await adsCol.updateOne({ad_archive_id:ad.ad_archive_id},{$max:{last_seen:now}});updated++;
     if(thumbWorker&&!found.thumbnail_r2&&['demand_crawler','user_agent'].includes(found.source))thumbWorker.enqueue(ad);
   }
   if(observationsCol){
     await observationsCol.updateOne({job_id:job.id,ad_archive_id:ad.ad_archive_id},{$setOnInsert:{job_id:job.id,target_id:job.target_id,target_key:target.target_key||null,ad_archive_id:ad.ad_archive_id,keyword_norm:target.keyword_norm||null,country:target.country||null,observed_at:new Date(now),is_new:isNew}}, {upsert:true});
   }
   eventRows.push({event_type:'ad_ingested',target_id:job.target_id,job_id:job.id,ad_archive_id:ad.ad_archive_id,payload:{is_new:isNew,country:target.country||null},status:'pending',available_at:new Date(now).toISOString()});
 }
 const rejected=Math.max(0,(Array.isArray(ads)?ads.length:0)-v.ads.length);
 await sb.post('/rest/v1/crawl_ingest_batches',{job_id:job.id,worker_id:worker.id,batch_no:batchNo,idempotency_key:idempotencyKey,payload_hash:payloadHash,ads_count:ads.length,accepted_count:v.ads.length,new_count:inserted,updated_count:updated,rejected_count:rejected,status:rejected?'partial':'processed',processed_at:new Date(now).toISOString()});
 if(eventRows.length)await sb.post('/rest/v1/crawl_events',eventRows);
 return {duplicate:false,accepted:v.ads.length,new:inserted,updated,rejected,errors:v.errors.slice(0,10)};
}
module.exports={ingestBatch,getJobForLease,canonicalHash,httpError};
