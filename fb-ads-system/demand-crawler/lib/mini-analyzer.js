'use strict';
function vnHour(now=new Date()){return Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Saigon',hour:'2-digit',hour12:false}).format(now));}
function isFullWindow(now=new Date()){const h=vnHour(now);return h>=23||h<1;}
async function claimEvents(sb,{owner,limit=100,now=new Date()}={}){
 const rows=await sb.get(`/rest/v1/crawl_events?select=*&event_type=eq.ad_ingested&status=eq.pending&available_at=lte.${encodeURIComponent(now.toISOString())}&order=created_at.asc&limit=${limit}`);
 const claimed=[];
 for(const ev of rows||[]){
   const updated=await sb.patch(`/rest/v1/crawl_events?id=eq.${ev.id}&status=eq.pending`,{status:'processing',lease_owner:owner,lease_expires_at:new Date(now.getTime()+120000).toISOString(),attempts:(ev.attempts||0)+1});
   if(Array.isArray(updated)&&updated.length)claimed.push(updated[0]);
 }
 return claimed;
}
async function runMiniAnalyzer({sb,rawCol,analyzedCol,esClient,analyzeFn,syncEsFn,owner='mini-analyzer',limit=100,now=new Date(),pauseDuringFull=true,onAnalyzed}){
 if(pauseDuringFull&&isFullWindow(now))return {skipped:'full_window',processed:0};
 const events=await claimEvents(sb,{owner,limit,now});
 if(!events.length)return {processed:0,events:0};
 const ids=[...new Set(events.map(e=>String(e.ad_archive_id)))];
 const raw=await rawCol.find({ad_archive_id:{$in:ids}}).toArray();
 const analyze=analyzeFn||require('../../analyzer/analyzer').analyzeAllAdsGlobally;
 const analyzed=analyze(raw,null,{now:now.getTime()}).map(ad=>({...ad,analysis_source:'mini',provisional_fields:['duplicates_count','duplicate_group_size','is_group_rep','score','trending_score','scaling_score'],analyzed_at:now.getTime()}));
 if(analyzed.length){
   await analyzedCol.bulkWrite(analyzed.map(ad=>{const {_id,...rest}=ad;return {updateOne:{filter:{ad_archive_id:String(ad.ad_archive_id)},update:{$set:{...rest,ad_archive_id:String(ad.ad_archive_id)}},upsert:true}};}));
   if(esClient){const sync=syncEsFn||require('../../analyzer/analyzer').syncToElasticsearch;await sync(esClient,analyzed);}
 }
 const analyzedIds=new Set(analyzed.map(a=>String(a.ad_archive_id)));
 const byId=new Map(analyzed.map(a=>[String(a.ad_archive_id),a]));
 for(const ev of events){
   const ok=analyzedIds.has(String(ev.ad_archive_id));
   await sb.patch(`/rest/v1/crawl_events?id=eq.${ev.id}`,{status:ok?'processed':'pending',processed_at:ok?now.toISOString():null,available_at:ok?ev.available_at:new Date(now.getTime()+60000).toISOString(),lease_owner:null,lease_expires_at:null});
   if(ok&&onAnalyzed)await onAnalyzed({event:ev,ad:byId.get(String(ev.ad_archive_id))});
 }
 return {processed:analyzed.length,events:events.length};
}
module.exports={runMiniAnalyzer,claimEvents,isFullWindow,vnHour};
