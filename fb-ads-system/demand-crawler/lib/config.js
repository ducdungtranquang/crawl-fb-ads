'use strict';
function intEnv(env,name,fallback,min,max){const n=Number(env[name]);if(!Number.isFinite(n))return fallback;return Math.min(max,Math.max(min,Math.floor(n)));}
function boolEnv(env,name,fallback=false){const v=String(env[name]??'').trim().toLowerCase();if(['1','true','yes','on'].includes(v))return true;if(['0','false','no','off'].includes(v))return false;return fallback;}
function loadConfig(env=process.env){
 return {
  enabled:boolEnv(env,'DEMAND_CRAWLER_ENABLED',false),
  port:intEnv(env,'DEMAND_API_PORT',5005,1,65535),
  supabaseUrl:String(env.SUPABASE_URL||'').trim().replace(/\/+$/,''),
  supabaseServiceRoleKey:String(env.SUPABASE_SERVICE_ROLE_KEY||'').trim(),
  mongoUri:String(env.MONGO_URI||'').trim(),
  mongoDb:String(env.MONGO_DB||'fb_ads').trim(),
  analyzerDb:String(env.ANALYZER_DB||'fb_ads_analyzer').trim(),
  elasticsearchUrl:String(env.ELASTICSEARCH_URL||'').trim(),
  telegramBotToken:String(env.TELEGRAM_BOT_TOKEN||'').trim(),
  adminToken:String(env.DEMAND_ADMIN_TOKEN||'').trim(),
  syncIntervalMs:intEnv(env,'DEMAND_SYNC_INTERVAL_MS',300000,30000,3600000),
  schedulerIntervalMs:intEnv(env,'DEMAND_SCHEDULER_INTERVAL_MS',60000,10000,3600000),
  miniIntervalMs:intEnv(env,'MINI_ANALYZER_INTERVAL_MS',30000,5000,3600000),
  matcherIntervalMs:intEnv(env,'ALERT_MATCHER_INTERVAL_MS',60000,10000,3600000),
  leaseSeconds:intEnv(env,'DEMAND_JOB_LEASE_SECONDS',90,30,900),
  maxBatchAds:intEnv(env,'DEMAND_INGEST_MAX_BATCH_ADS',100,1,100),
  refreshIntervalMinutes:720,
  telegramDailyQuota:intEnv(env,'ALERT_TELEGRAM_DAILY_QUOTA',5,1,50),
  quietStartHour:intEnv(env,'ALERT_QUIET_START_HOUR',23,0,23),
  quietEndHour:intEnv(env,'ALERT_QUIET_END_HOUR',7,0,23),
  pauseMiniDuringFull:boolEnv(env,'MINI_ANALYZER_PAUSE_DURING_FULL',true),
  runLoops:boolEnv(env,'DEMAND_RUN_LOOPS',true),
 };
}
function requireServerConfig(c){const missing=[];for(const [k,v] of [['SUPABASE_URL',c.supabaseUrl],['SUPABASE_SERVICE_ROLE_KEY',c.supabaseServiceRoleKey],['MONGO_URI',c.mongoUri]])if(!v)missing.push(k);if(missing.length)throw new Error('Missing env: '+missing.join(', '));return c;}
module.exports={loadConfig,requireServerConfig,intEnv,boolEnv};
