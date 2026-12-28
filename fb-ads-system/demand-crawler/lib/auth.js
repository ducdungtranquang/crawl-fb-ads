'use strict';
const crypto=require('crypto');
function sha256(v){return crypto.createHash('sha256').update(String(v)).digest('hex');}
function timingEqual(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&crypto.timingSafeEqual(x,y);}
function bearer(req){const h=req.headers?.authorization||req.headers?.Authorization||'';const m=String(h).match(/^Bearer\s+(.+)$/i);return m?m[1].trim():'';}
async function authenticateWorker(sb,req,requiredScope){
 const token=bearer(req);if(!token)return null;
 const rows=await sb.get(`/rest/v1/crawl_workers?select=id,name,scopes,status,max_concurrency,token_hash&token_hash=eq.${sha256(token)}&status=eq.active&limit=1`);
 const w=Array.isArray(rows)?rows[0]:null;if(!w||!timingEqual(w.token_hash,sha256(token)))return null;
 const scopes=Array.isArray(w.scopes)?w.scopes:[];
 if(requiredScope&&!scopes.includes(requiredScope)&&!scopes.includes('crawl:*'))return null;
 return w;
}
function isAdmin(req,adminToken){return Boolean(adminToken)&&timingEqual(bearer(req),adminToken);}
module.exports={sha256,timingEqual,bearer,authenticateWorker,isAdmin};
