'use strict';
function normalizeText(s){return String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/đ/g,'d').replace(/Đ/g,'d').toLowerCase().replace(/\s+/g,' ').trim();}
function isNotable(ad){return (ad.duplicate_group_size||0)>=2||(ad.score||0)>=12||ad.filter_signals?.is_weekly_winner===true||ad.filter_signals?.is_ready_to_scale===true;}
function matchesAd(ad,sub,target){
 const f=sub.filters_snapshot||{};
 if(target?.country&&Array.isArray(ad.countries_lower)&&ad.countries_lower.length&&!ad.countries_lower.map(x=>String(x).toLowerCase()).includes(String(target.country).toLowerCase()))return false;
 if(f.industry&&ad.industry!==f.industry)return false;
 if(f.estimated_spend&&String(ad.estimated_spend||'').toUpperCase()!==String(f.estimated_spend).toUpperCase().replace(/_/g,' '))return false;
 if((ad.creative_rank??0)>2)return false;
 if(target?.kind==='page'){
   if(target.page_id&&ad.page_id&&String(ad.page_id)!==String(target.page_id))return false;
   if(!target.page_id&&normalizeText(ad.page_name)!==normalizeText(target.page_name_display))return false;
 }else if(target?.kind==='keyword'){
   const q=normalizeText(target.keyword_display);const hay=normalizeText([ad.text,ad.headline,ad.description,ad.page_name].filter(Boolean).join(' '));
   const tokens=q.split(/[^a-z0-9]+/).filter(Boolean);
   if(tokens.length===1){if(!new Set(hay.split(/[^a-z0-9]+/).filter(Boolean)).has(tokens[0]))return false;}
   else if(!hay.includes(q))return false;
 }
 const only=f.only_notable??(target?.kind==='keyword');
 if(only&&!isNotable(ad))return false;
 return true;
}
async function createDeliveriesForAnalyzed({sb,event,ad,now=new Date()}){
 if(!ad)return {created:0,suppressed:0};
 const subs=await sb.get(`/rest/v1/crawl_subscriptions?select=*,crawl_targets(*)&target_id=eq.${event.target_id}&status=eq.active&limit=1000`);
 let created=0,suppressed=0;
 for(const sub of subs||[]){
   const target=sub.crawl_targets||{};
   if(!matchesAd(ad,sub,target))continue;
   const baseline=sub.baseline_at?Date.parse(sub.baseline_at):0;
   const isBaseline=!(typeof ad.first_seen==='number'&&ad.first_seen>baseline);
   const row={subscription_id:sub.id,follow_id:sub.source_type==='alert_follow'?sub.source_id:null,user_id:sub.user_id,ad_archive_id:String(ad.ad_archive_id),delivery_kind:isNotable(ad)?'notable':'new',status:isBaseline?'suppressed_baseline':'pending',payload:{target_id:event.target_id,page_name:ad.page_name||null,text:String(ad.text||ad.headline||'').slice(0,300),label:target.keyword_display||target.page_name_display||target.kind}};
   try{const out=await sb.post('/rest/v1/alert_deliveries?on_conflict=subscription_id,ad_archive_id,delivery_kind',row,{headers:{Prefer:'resolution=ignore-duplicates,return=representation'}});if(Array.isArray(out)&&out.length){isBaseline?suppressed++:created++;}}
   catch(e){if(!String(e.message).includes('409'))throw e;}
 }
 return {created,suppressed};
}
function vnParts(now){const p=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Saigon',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hour12:false}).formatToParts(now);return Object.fromEntries(p.map(x=>[x.type,x.value]));}
function isQuiet(now,start=23,end=7){const h=Number(vnParts(now).hour);return start>end?(h>=start||h<end):(h>=start&&h<end);}
function dayStartVnIso(now){const p=vnParts(now);return new Date(`${p.year}-${p.month}-${p.day}T00:00:00+07:00`).toISOString();}
async function sendPendingDigests({sb,botToken,fetchFn=fetch,now=new Date(),dailyQuota=5,quietStartHour=23,quietEndHour=7}){
 if(isQuiet(now,quietStartHour,quietEndHour))return {skipped:'quiet_hours',sent:0};
 const rows=await sb.get(`/rest/v1/alert_deliveries?select=*&status=eq.pending&order=created_at.asc&limit=500`);
 const byUser=new Map();for(const r of rows||[]){if(!byUser.has(r.user_id))byUser.set(r.user_id,[]);byUser.get(r.user_id).push(r);}
 let sent=0,failed=0,suppressed=0;
 for(const [userId,deliveries] of byUser){
   const links=await sb.get(`/rest/v1/telegram_links?select=chat_id,status&user_id=eq.${encodeURIComponent(userId)}&status=eq.active&limit=1`);
   const link=Array.isArray(links)?links[0]:null;if(!link)continue;
   const sentToday=await sb.get(`/rest/v1/alert_deliveries?select=id&user_id=eq.${encodeURIComponent(userId)}&status=eq.sent&sent_at=gte.${encodeURIComponent(dayStartVnIso(now))}&limit=100`);
   if((sentToday||[]).length>=dailyQuota){for(const d of deliveries.slice(0,50))await sb.patch(`/rest/v1/alert_deliveries?id=eq.${d.id}`,{status:'suppressed_quota'});suppressed+=Math.min(50,deliveries.length);continue;}
   const batch=deliveries.slice(0,10);
   const lines=[`📬 Ad mới theo dõi: ${batch.length} ad`];
   for(const d of batch)lines.push(`• ${d.payload?.page_name||'Page'} — ${String(d.payload?.text||'').slice(0,100)}`);
   lines.push('🔗 https://ads-spy-tool.tech/theo-doi');
   const res=await fetchFn(`https://api.telegram.org/bot${botToken}/sendMessage`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:link.chat_id,text:lines.join('\n'),disable_web_page_preview:true})});
   let body=null;try{body=await res.json();}catch{}
   if(res.ok&&body?.ok){for(const d of batch)await sb.patch(`/rest/v1/alert_deliveries?id=eq.${d.id}`,{status:'sent',telegram_message_id:body.result?.message_id||null,sent_at:now.toISOString(),attempts:(d.attempts||0)+1});sent++;}
   else{const blocked=res.status===403||body?.error_code===403;for(const d of batch)await sb.patch(`/rest/v1/alert_deliveries?id=eq.${d.id}`,{status:blocked?'failed':'pending',attempts:(d.attempts||0)+1,next_attempt_at:new Date(now.getTime()+300000).toISOString(),error_code:blocked?'telegram_blocked':'telegram_send_failed'});if(blocked)await sb.patch(`/rest/v1/telegram_links?user_id=eq.${encodeURIComponent(userId)}`,{status:'blocked'});failed++;}
 }
 return {sent,failed,suppressed};
}
async function runSafetyMatcher({sb,analyzedCol,sinceMs,now=new Date()}){
 const subs=await sb.get('/rest/v1/crawl_subscriptions?select=*,crawl_targets(*)&status=eq.active&limit=1000');
 let created=0,suppressed=0;
 const ads=await analyzedCol.find({first_seen:{$gt:sinceMs},is_group_rep:true,creative_rank:{$in:[0,1,2]}}).sort({first_seen:-1}).limit(5000).toArray();
 for(const sub of subs||[]){
   const target=sub.crawl_targets||{};const baseline=sub.baseline_at?Date.parse(sub.baseline_at):0;
   for(const ad of ads){
     if(!matchesAd(ad,sub,target))continue;
     const isBaseline=!(typeof ad.first_seen==='number'&&ad.first_seen>baseline);
     const row={subscription_id:sub.id,follow_id:sub.source_type==='alert_follow'?sub.source_id:null,user_id:sub.user_id,ad_archive_id:String(ad.ad_archive_id),delivery_kind:isNotable(ad)?'notable':'new',status:isBaseline?'suppressed_baseline':'pending',payload:{target_id:sub.target_id,page_name:ad.page_name||null,text:String(ad.text||ad.headline||'').slice(0,300),label:target.keyword_display||target.page_name_display||target.kind}};
     const out=await sb.post('/rest/v1/alert_deliveries?on_conflict=subscription_id,ad_archive_id,delivery_kind',row,{headers:{Prefer:'resolution=ignore-duplicates,return=representation'}});
     if(Array.isArray(out)&&out.length){isBaseline?suppressed++:created++;}
   }
 }
 return {created,suppressed,ads:ads.length,subscriptions:(subs||[]).length};
}
module.exports={normalizeText,isNotable,matchesAd,createDeliveriesForAnalyzed,sendPendingDigests,runSafetyMatcher,isQuiet,dayStartVnIso};
