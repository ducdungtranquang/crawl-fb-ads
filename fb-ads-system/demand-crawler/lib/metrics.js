'use strict';
async function countRows(sb,path){const rows=await sb.get(path);return Array.isArray(rows)?rows.length:0;}
async function collectMetrics(sb,now=new Date()){
 const overdueBefore=new Date(now.getTime()-12*3600000).toISOString();
 const [targets,subscriptions,queued,running,failed,events,deliveries,workers,overdue]=await Promise.all([
  countRows(sb,'/rest/v1/crawl_targets?select=id&desired_state=eq.active&limit=10000'),
  countRows(sb,'/rest/v1/crawl_subscriptions?select=id&status=eq.active&limit=10000'),
  countRows(sb,'/rest/v1/crawl_jobs?select=id&status=eq.queued&limit=10000'),
  countRows(sb,'/rest/v1/crawl_jobs?select=id&status=in.(leased,running)&limit=10000'),
  countRows(sb,'/rest/v1/crawl_jobs?select=id&status=eq.failed&limit=10000'),
  countRows(sb,'/rest/v1/crawl_events?select=id&status=in.(pending,processing)&limit=10000'),
  countRows(sb,'/rest/v1/alert_deliveries?select=id&status=eq.pending&limit=10000'),
  sb.get('/rest/v1/crawl_workers?select=id,name,status,last_heartbeat_at,max_concurrency&limit=100'),
  countRows(sb,`/rest/v1/crawl_targets?select=id&desired_state=eq.active&or=(last_success_at.is.null,last_success_at.lt.${encodeURIComponent(overdueBefore)})&limit=10000`),
 ]);
 return {at:now.toISOString(),sla_hours:12,targets_active:targets,subscriptions_active:subscriptions,jobs:{queued,running,failed},targets_overdue_sla:overdue,outbox_pending:events,deliveries_pending:deliveries,workers:workers||[]};
}
module.exports={collectMetrics};
