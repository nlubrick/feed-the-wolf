"use strict";
/* Ratings: the stores' own review dialog after the 10th, 40th and 80th cleared level, each once, 60 days apart. */
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const html=fs.readFileSync(path.join(__dirname,"..","index.html"),"utf8");
const block=html.slice(html.indexOf("/* ---------- ratings ---------- */"),html.indexOf('$("rate-app").hidden'));
const DAY=864e5;
function game({plugin=true,platform="ios",locked=false,daily=false,cleared=0,store={}}={}){
  const asks=[],timers=[],saved=new Map(Object.entries(store));
  const ctx={
    window:{Capacitor:{getPlatform:()=>platform,Plugins:plugin?{InAppReview:{requestReview:async()=>{asks.push(Date.now());}}}:{}}},
    localStorage:{getItem:k=>saved.has(k)?saved.get(k):null,setItem:(k,v)=>saved.set(k,String(v))},
    LEVELS:Array.from({length:100}),cleared:Object.fromEntries(Array.from({length:cleared},(_,i)=>[i,true])),
    daily,storeLocked:()=>locked,setTimeout:f=>timers.push(f),Date:{now:()=>ctx.now},now:200*DAY
  };
  vm.runInNewContext(block+"\nthis.api={reviewDue,maybeAskForReview,storePageUrl};",ctx);
  const run=async()=>{ctx.api.maybeAskForReview();while(timers.length)timers.shift()();await new Promise(r=>setImmediate(r));};
  return{ctx,asks,saved,run,api:ctx.api};
}
test("No dialog before the 10th cleared level; one at the 10th; not again at the 11th",async()=>{
  const g=game({cleared:9});await g.run();assert.equal(g.asks.length,0);
  g.ctx.cleared[9]=true;await g.run();assert.equal(g.asks.length,1);
  g.ctx.cleared[10]=true;await g.run();assert.equal(g.asks.length,1);
});
test("The next milestone waits at least 60 days; a player past several milestones is asked once",async()=>{
  const g=game({cleared:40,store:{"ftw-review-asked":JSON.stringify({10:200*DAY-10*DAY})}});
  await g.run();assert.equal(g.asks.length,0,"asked 10 days ago");
  g.ctx.now+=55*DAY;await g.run();assert.equal(g.asks.length,1);
  const h=game({cleared:85});await h.run();await h.run();
  assert.equal(h.asks.length,1);assert.deepEqual(Object.keys(JSON.parse(h.saved.get("ftw-review-asked"))).sort(),["10","40","80"]);
});
test("Never during a purchase, a daily puzzle, on the web, or without the plugin",async()=>{
  for(const opts of [{locked:true},{daily:true},{plugin:false},{plugin:false,platform:"web"}]){
    const g=game({cleared:10,...opts});await g.run();assert.equal(g.asks.length,0,JSON.stringify(opts));
  }
});
test("The Rate button opens the right store page, and is hidden on the web",()=>{
  assert.match(game({platform:"ios"}).api.storePageUrl(),/^https:\/\/apps\.apple\.com\/app\/id6835606492\?action=write-review$/);
  assert.match(game({platform:"android"}).api.storePageUrl(),/play\.google\.com\/store\/apps\/details\?id=com\.failureentertainment\.feedthewolf/);
  assert.equal(game({platform:"web"}).api.storePageUrl(),null);
  assert.match(html,/id="rate-app" type="button" hidden>/);
  assert.match(html,/maybeAskForReview\(\);/);
  const pkg=JSON.parse(fs.readFileSync(path.join(__dirname,"..","package.json"),"utf8"));
  assert.match(pkg.dependencies["@capacitor-community/in-app-review"],/^\^8\./);
});
