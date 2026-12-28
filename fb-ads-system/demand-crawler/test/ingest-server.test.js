'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {ingestBatch}=require('../lib/ingest');const {mapClaimedJob}=require('../server');
function mockSb(){const batches=[];const events=[];return {batches,events,get:async p=>p.includes('crawl_ingest_batches')?batches.filter(b=>p.includes(encodeURIComponent(b.idempotency_key))):[],post:async(p,row)=>{if(p.includes('crawl_ingest_batches'))batches.push(row);if(p.includes('crawl_events'))events.push(...row);return Array.isArray(row)?row:[row];}};}
test('ingest inserts new, updates old only last_seen, idempotent duplicate',async()=>{
 const sb=mockSb();const docs=new Map();let updates=[];
 const adsCol={findOne:async q=>docs.get(q.ad_archive_id)||null,insertOne:async d=>docs.set(d.ad_archive_id,d),updateOne:async(q,u)=>{updates.push(u);}};
 const observationsCol={updateOne:async()=>{}};const job={id:'job1',target_id:'t1',crawl_targets:{kind:'keyword',keyword_display:'áo mưa',keyword_norm:'ao mua',country:'VN',target_key:'k'}};
 const ad={ad_archive_id:'123456',page_name:'Shop',text:'Áo mưa',images:[],videos:[],platforms:['FACEBOOK']};
 let r=await ingestBatch({sb,adsCol,observationsCol,job,worker:{id:'w1'},batchNo:0,idempotencyKey:'b1',ads:[ad],now:1000});
 assert.equal(r.new,1);assert.equal(docs.get('123456').source,'demand_crawler');assert.equal(sb.events.length,1);
 r=await ingestBatch({sb,adsCol,observationsCol,job,worker:{id:'w1'},batchNo:0,idempotencyKey:'b1',ads:[ad],now:2000});
 assert.equal(r.duplicate,true);
 r=await ingestBatch({sb,adsCol,observationsCol,job,worker:{id:'w1'},batchNo:1,idempotencyKey:'b2',ads:[ad],now:3000});
 assert.equal(r.updated,1);assert.deepEqual(updates.at(-1),{$max:{last_seen:3000}});
});
test('claim mapping flattens keyword/page and SLA12',()=>{
 assert.equal(mapClaimedJob({job_id:'j',target_id:'t',kind:'page',page_name_display:'Shop',country:'VN',lease_token:'x'}).page_name,'Shop');
 assert.equal(mapClaimedJob({job_id:'j',kind:'keyword',keyword_display:'kem',country:'VN'}).sla_hours,12);
});
