import { createServer, type Server } from "node:http";
import type { ChaosAction } from "../chaos/controller";
import type { Metrics } from "./metrics";

/**
 * Live dashboard: a tiny HTTP server (no framework, no build step) that serves one HTML page and a
 * JSON snapshot of the Metrics object once a second. Open http://localhost:<port> during a run.
 *   holds / conflicts / bookings / promotions, error rate, throughput, p50/p95/p99, loadgen lag,
 *   queue and outbox depth, chaos event log, and buttons that trigger chaos by hand.
 */
export interface DashboardDeps {
  metrics: Metrics;
  meta: () => Record<string, unknown>;
  onChaos: (a: ChaosAction) => Promise<void>;
}

export function startDashboard(port: number, deps: DashboardDeps): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      const m = deps.metrics;
      const body = { meta: deps.meta(), elapsedS: m.elapsedS(), series: m.series.slice(-240), summary: m.summary(), events: m.events.slice(-60), gauges: m.gauges };
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chaos") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          const action = JSON.parse(Buffer.concat(chunks).toString()) as ChaosAction;
          void deps.onChaos(action).catch((e: Error) => deps.metrics.event("chaos-error", e.message));
          res.writeHead(202).end("{}");
        } catch {
          res.writeHead(400).end("{}");
        }
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port })));
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BusFlow traffic simulator</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--ink:#16181d;--mute:#667085;--line:#e4e7ec;--a:#2563eb;--b:#16a34a;--c:#dc2626;--d:#d97706;--e:#7c3aed}
@media (prefers-color-scheme:dark){:root{--bg:#0e1116;--card:#171b22;--ink:#e8eaee;--mute:#8b93a1;--line:#272d38;--a:#60a5fa;--b:#4ade80;--c:#f87171;--d:#fbbf24;--e:#a78bfa}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,sans-serif}
header{padding:14px 16px;display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}h1{font-size:18px;margin:0}.mute{color:var(--mute)}
main{padding:0 16px 24px;display:grid;gap:12px;max-width:1200px;margin:auto}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px}
.tile,.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.tile b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.tile span{color:var(--mute);font-size:12px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:800px){.row{grid-template-columns:1fr}}
h2{font-size:13px;margin:0 0 6px;color:var(--mute);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
canvas{width:100%;height:170px;display:block}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:3px 6px;border-bottom:1px solid var(--line)}th:first-child,td:first-child{text-align:left}th{color:var(--mute);font-weight:600}
.ev{max-height:210px;overflow:auto;font:12px ui-monospace,monospace}.ev div{padding:1px 0}.chaos{color:var(--d)}.bug{color:var(--c);font-weight:700}
button{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:6px 10px;cursor:pointer;margin:2px}button:hover{border-color:var(--a)}
.legend span{margin-right:10px;font-size:12px}.legend i{display:inline-block;width:10px;height:3px;margin-right:4px;vertical-align:middle}
</style></head><body>
<header><h1>BusFlow traffic simulator</h1><span class="mute" id="meta"></span></header>
<main>
<div class="tiles" id="tiles"></div>
<div class="row">
 <div class="card"><h2>Throughput (req/s)</h2><canvas id="c1"></canvas><div class="legend"><span><i style="background:var(--b)"></i>ok</span><span><i style="background:var(--d)"></i>expected 4xx (409/429)</span><span><i style="background:var(--c)"></i>errors</span></div></div>
 <div class="card"><h2>Latency, last second (ms)</h2><canvas id="c2"></canvas><div class="legend"><span><i style="background:var(--b)"></i>p50</span><span><i style="background:var(--a)"></i>p95</span><span><i style="background:var(--c)"></i>p99</span></div></div>
</div>
<div class="row">
 <div class="card"><h2>Per endpoint (whole run)</h2><table id="ops"></table></div>
 <div class="card"><h2>Chaos</h2><div id="btns"></div><h2 style="margin-top:10px">Events</h2><div class="ev" id="events"></div></div>
</div>
</main>
<script>
const $=id=>document.getElementById(id);
const btns=[["Kill a worker",{type:"kill-worker",downS:4}],["Kill all workers",{type:"kill-all-workers",downS:6}],["Kill API",{type:"kill-api",downS:3}],["Redis restart",{type:"redis-restart",mode:"persist",downS:3}],["Redis wipe",{type:"redis-restart",mode:"wipe",downS:3}],["Webhook storm",{type:"webhooks",patch:{delayMaxMs:1500,dupProb:.3,maxExtraCopies:3,dropProb:.1,flakyProb:.1,doublePayProb:.03,forgeProb:.05,slowProb:.05,slowDelayMs:40000,refundFailProb:.1,refundAmbiguousProb:.05},label:"webhook storm (manual)"}],["Gateway calm",{type:"webhooks",patch:{dupProb:0,dropProb:0,flakyProb:0,doublePayProb:0,forgeProb:0,slowProb:0,delayMaxMs:50,refundFailProb:0,refundAmbiguousProb:0,orderFailProb:0},label:"gateway calm (manual)"}]];
$("btns").innerHTML=btns.map((b,i)=>'<button data-i="'+i+'">'+b[0]+'</button>').join("");
$("btns").onclick=e=>{const i=e.target.dataset.i;if(i!==undefined)fetch("/api/chaos",{method:"POST",body:JSON.stringify(btns[i][1])})};
const css=n=>getComputedStyle(document.documentElement).getPropertyValue(n);
function chart(cv,series,colors,max){const dpr=devicePixelRatio||1,w=cv.clientWidth,h=cv.clientHeight;cv.width=w*dpr;cv.height=h*dpr;const g=cv.getContext("2d");g.scale(dpr,dpr);g.clearRect(0,0,w,h);
 const n=Math.max(...series.map(s=>s.length),2);const top=max||Math.max(1,...series.flat())*1.1;
 g.strokeStyle=css("--line");g.fillStyle=css("--mute");g.font="11px system-ui";g.lineWidth=1;
 for(let i=0;i<=4;i++){const y=h-18-(h-26)*i/4;g.beginPath();g.moveTo(34,y);g.lineTo(w,y);g.stroke();g.fillText(Math.round(top*i/4),0,y+3)}
 series.forEach((s,k)=>{g.strokeStyle=css(colors[k]);g.lineWidth=1.6;g.beginPath();s.forEach((v,i)=>{const x=34+(w-34)*i/(n-1),y=h-18-(h-26)*Math.min(v,top)/top;i?g.lineTo(x,y):g.moveTo(x,y)});g.stroke()})}
const tile=(l,v)=>'<div class="tile"><b>'+v+'</b><span>'+l+'</span></div>';
async function tick(){let s;try{s=await (await fetch("/api/state")).json()}catch{return}
 const c=s.summary.counters,S=s.series,last=S[S.length-1]||{},f=(k)=>c[k]||0;
 $("meta").textContent=Object.entries(s.meta).map(([k,v])=>k+": "+v).join("  ·  ")+"  ·  t="+s.elapsedS+"s";
 const er=(s.summary.errorRate*100).toFixed(2)+"%";
 $("tiles").innerHTML=[tile("sessions in flight",last.inflightSessions??0),tile("req/s now",last.rps??0),tile("peak req/s",s.summary.peakRps),tile("p50 ms (1s)",last.p50??0),tile("p95 ms (1s)",last.p95??0),tile("p99 ms (1s)",last.p99??0),tile("error rate",er),tile("holds ok",f("holds_ok")),tile("seat conflicts",f("hold_conflicts")),tile("bookings confirmed",f("bookings_confirmed")),tile("waitlist promotions",f("promotions")),tile("waitlist joined",f("waitlist_joined")),tile("cancels",f("cancels")),tile("rate limited",f("rate_limited")),tile("loadgen lag ms",last.lagMs??0),tile("queue due / active",(s.gauges.queue_due??0)+" / "+(s.gauges.queue_active??0)),tile("outbox pending",s.gauges.outbox_pending??0),tile("double bookings",s.gauges.double_bookings??0)].join("");
 chart($("c1"),[S.map(t=>t.okPerSec),S.map(t=>t.expectedPerSec),S.map(t=>t.errorsPerSec)],["--b","--d","--c"]);
 chart($("c2"),[S.map(t=>t.p50),S.map(t=>t.p95),S.map(t=>t.p99)],["--b","--a","--c"]);
 const rows=Object.entries(s.summary.ops).sort((a,b)=>b[1].latencyMs.count-a[1].latencyMs.count);
 $("ops").innerHTML='<tr><th>op</th><th>count</th><th>ok</th><th>4xx exp.</th><th>err</th><th>p50</th><th>p95</th><th>p99</th></tr>'+rows.map(([n,o])=>'<tr><td>'+n+'</td><td>'+o.latencyMs.count+'</td><td>'+o.ok+'</td><td>'+o.expected+'</td><td>'+o.error+'</td><td>'+o.latencyMs.p50+'</td><td>'+o.latencyMs.p95+'</td><td>'+o.latencyMs.p99+'</td></tr>').join("");
 $("events").innerHTML=s.events.slice().reverse().map(e=>'<div class="'+(e.kind.startsWith("chaos")?"chaos":e.kind==="bug"?"bug":"")+'">['+e.t+'s] '+e.message+'</div>').join("")}
tick();setInterval(tick,1000);
</script></body></html>`;
