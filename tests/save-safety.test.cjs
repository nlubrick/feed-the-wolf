"use strict";
/* 1.0.1: progress went back when an Apple purchase or restore sheet opened (iOS restarted the web view before its
   storage reached disk), and boards could stay small after the wolf's tip box went away.
   These tests run the real code (store-bridge-v1.js, progress-store-v1.js and the game's own functions from index.html)
   against stand-ins for native storage, the store and the screen, and check what actually happens in each failure case. */
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const root=path.resolve(__dirname,"..");
const read=f=>fs.readFileSync(path.join(root,f),"utf8");
const html=read("index.html");
const tick=(ms=0)=>new Promise(r=>setTimeout(r,ms));
const settle=async()=>{for(let i=0;i<20;i++)await tick();};
/* Waits for a store flow, but no longer than `ms`: if a regression sends the request to the (never answering) test store,
   the test fails on its assertions instead of hanging. */
const within=(p,ms=50)=>Promise.race([p,tick(ms)]);

/* ---------- stand-ins ---------- */
function webStorage(seed={}){
  const data=new Map(Object.entries(seed));
  return{data,getItem:k=>data.has(k)?data.get(k):null,setItem:(k,v)=>data.set(k,String(v)),removeItem:k=>data.delete(k)};
}
/* Capacitor Preferences: every call is async; `delay` says how long each set takes (so later writes can finish first). */
function preferences(opts={}){
  const data=new Map(),log=[];let active=0,maxActive=0,calls=0;
  const prefs={
    data,log,get maxActive(){return maxActive;},
    failSets:opts.failSets||0,corrupt:!!opts.corrupt,
    set({key,value}){
      const n=calls++;active++;maxActive=Math.max(maxActive,active);log.push(["start",value]);
      const wait=typeof opts.delay==="function"?opts.delay(n,value):(opts.delay||1);
      return new Promise((resolve,reject)=>setTimeout(()=>{
        active--;
        if(prefs.failSets>0){prefs.failSets--;log.push(["fail",value]);reject(new Error("disk full"));return;}
        data.set(key,prefs.corrupt?value.slice(0,-1):value);log.push(["end",value]);resolve();
      },wait));
    },
    async get({key}){return{value:data.has(key)?data.get(key):null};}
  };
  return prefs;
}
function loadBridge(){
  const window={};
  vm.runInNewContext(read("store-catalog-v1.js")+read("store-bridge-v1.js"),{window});
  return window;
}
function loadProgress(local,indexedDB=null){
  const host={localStorage:local,indexedDB};
  vm.runInNewContext(read("progress-store-v1.js"),{window:host,console:{warn(){}}});
  return host.FTWProgress;
}
const BONUS=(()=>{const w={};vm.runInNewContext(read("bonus-levels-v1.js"),{window:w});return w.FTWBonus;})();
const stageOf=li=>BONUS.puzzleStage(li).number;
const saveText=(li,rev,extra={})=>JSON.stringify(Object.assign({cleared:{0:true},li,sv:2,cs:stageOf(li)},rev==null?{}:{rev},extra));

/* ---------- the game's own functions, lifted out of index.html ---------- */
/* Returns the source of `function name(...){...}` (or `async function`), matching braces outside strings and comments. */
function fn(name){
  let i=html.indexOf("\nasync function "+name+"(");
  if(i<0)i=html.indexOf("\nfunction "+name+"(");
  assert.ok(i>=0,"index.html has no function "+name);
  i++;let depth=0,j=html.indexOf("{",i);
  for(;j<html.length;j++){
    const c=html[j];
    if(c==="/"&&html[j+1]==="/"){j=html.indexOf("\n",j);continue;}
    if(c==="/"&&html[j+1]==="*"){j=html.indexOf("*/",j)+1;continue;}
    if(c==='"'||c==="'"||c==="`"){for(j++;html[j]!==c;j++)if(html[j]==="\\")j++;continue;}
    if(c==="{")depth++;
    else if(c==="}"&&--depth===0)return html.slice(i,j+1);
  }
  throw new Error("Unbalanced function "+name);
}
function between(a,b){
  const i=html.indexOf(a),j=html.indexOf(b,i);
  assert.ok(i>=0&&j>i,"Missing source fragment "+a);
  return html.slice(i,j);
}
const GAME=[
  between("let fullGame = false","/* Beta-only test tools"),
  "let BETA = null;",
  between("let lastStoreSeq","\n"),
  ...["ownsFullGame","hasFullAccess","stageForPuzzle","canEnterBonus","canPlay","nativeStore","storeGemCredits",
      "acceptGemPacks","noteStore","acceptEntitlement","placeAt","resumeUnlockedPlay","refreshStoreEntitlement",
      "storeAction","buyGemPack","secureSave","save","start","bootGame"].map(fn),
  between("const SAVE_NOT_CONFIRMED","\n")
].join("\n");
assert.match(GAME,/let lastStoreSeq = 0;/);

/* A game with everything except the functions above stubbed. `seed`: the four save copies. `store`: the native store. */
function game({local=webStorage(),prefs=null,store=null}={}){
  const window={localStorage:local,indexedDB:null};
  vm.runInNewContext(read("store-catalog-v1.js")+read("bonus-levels-v1.js")+read("store-bridge-v1.js"),{window});
  if(prefs)window.FTWNativeSave=window.FTWStoreBridge.backup(prefs);
  if(store)window.FeedTheWolfStore=store;
  vm.runInNewContext(read("progress-store-v1.js"),{window,console:{warn(){}}});
  const events=[],els={};
  const ctx={window,localStorage:local,console:{warn(){}},events,setTimeout,
    $:id=>els[id]||(els[id]={id,textContent:"",hidden:false,disabled:false}),els};
  const stubs=`
    var li=0,campaignStage=1,hardOn=false,daily=false,cleared={},stars={},owned={},worn={},gemUnlocked={},bonusResults={},
        legacyBonusGems=0,hints=0,hintPaid={},dailyDone={},seen={},fails={},gems=0,
        bonusController={stage:null,close(){events.push(["bonus-close"]);this.stage=null;}};
    const FREE_LEVEL_COUNT=5,FULL_UNLOCK_PRODUCT_ID="feed_the_wolf_full_unlock",CATALOG=window.FTWCatalog;
    const LEVELS=Array.from({length:100},(_, i)=>({id:i}));
    let nativeGemPacks={},storePrices={};
    function load(index){                       // what the real load() does with progress: gate, place, save
      if(!canPlay(index,daily)){openUnlock(index,daily);return false;}
      li=index;if(!daily)campaignStage=stageForPuzzle(index);
      events.push(["load",index,hardOn]);if(!daily)save();return true;
    }
    function openUnlock(index){pendingUnlockTarget={index,daily:false,stay:false};events.push(["unlock",index]);}
    function enterBonusStage(stage){campaignStage=stage.number;events.push(["bonus",stage.number]);save();return true;}
    function goToCampaignStage(n){const s=window.FTWBonus.at(n);if(s.type==="bonus")return enterBonusStage(s);campaignStage=n;events.push(["stage",n]);return load(s.puzzleIndex);}
    function show(v){events.push(["show",v]);}
    function syncPrizes(){gems=storeGemCredits();}
    function dressWolf(){} function renderWardrobe(){} function betaRefresh(){} function updateStoreButtons(){}
    function renderStore(){} function sfx(){} function reached(){return li+1;}
    function toast(m){events.push(["toast",m]);}
    function requestAnimationFrame(){}
  `;
  vm.runInNewContext(stubs+GAME+`
    this.api={save,secureSave,start,bootGame,storeAction,buyGemPack,refreshStoreEntitlement,acceptGemPacks,storeGemCredits,
      get:()=>({li,campaignStage,hardOn,fullGame,progressReady,heldPosition,saveRev,nativeGemPacks,gems}),
      set:o=>{if("li" in o)li=o.li;if("fullGame" in o)fullGame=o.fullGame;if("hardOn" in o)hardOn=o.hardOn;}};`,ctx);
  return Object.assign(ctx.api,{events,els,local,window});
}
/* A native store that answers only when told to (resolve), so tests can control the order of answers. */
function controlledStore(){
  const calls=[],pending=[];
  const ask=(kind)=>(productId)=>new Promise((resolve,reject)=>{calls.push(kind);pending.push({kind,resolve,reject,productId});});
  return{calls,pending,status:ask("status"),purchase:ask("purchase"),restore:ask("restore")};
}
const FULL="feed_the_wolf_full_unlock";
const savedLi=g=>JSON.parse(g.local.getItem("ftw-save")).li;

/* ================= 1. Preferences.set calls are really one at a time ================= */
test("Native saves run one at a time: a slow older write can never land on top of a newer one",async()=>{
  const prefs=preferences({delay:n=>n===0?40:1});   // the first write is slow, the next ones fast
  const {FTWStoreBridge}=loadBridge(),b=FTWStoreBridge.backup(prefs);
  const a=b.put(saveText(1,1));await tick(2);              // the first write is under way (slowly)
  const c=b.put(saveText(2,2));await tick(2);
  const d=b.put(saveText(3,3));await tick(2);
  assert.equal(prefs.log.filter(e=>e[0]==="start").length,1,"no later write starts while the first is running");
  assert.deepEqual(await Promise.all([a,c,d]),[true,true,true]);
  assert.equal(prefs.maxActive,1,"never two Preferences.set calls at once");
  assert.equal(JSON.parse(prefs.data.get("ftw-save")).rev,3,"the newest save is what native storage holds");
  const order=prefs.log.filter(e=>e[0]==="end").map(e=>JSON.parse(e[1]).rev);
  assert.deepEqual(order,[...order].sort((x,y)=>x-y),"writes land in the order they were made");
});
test("A burst of saves coalesces: superseded saves are skipped, and they report the newest write's result",async()=>{
  const prefs=preferences({delay:5});
  const b=loadBridge().FTWStoreBridge.backup(prefs);
  const results=[];for(let i=1;i<=6;i++)results.push(b.put(saveText(i,i)));
  assert.deepEqual(await Promise.all(results),[true,true,true,true,true,true]);
  assert.ok(prefs.log.filter(e=>e[0]==="start").length<6,"not every intermediate save is written");
  assert.equal(JSON.parse(prefs.data.get("ftw-save")).rev,6);
});

/* ================= 2. Native save failures are reported, and the store is not opened ================= */
test("A failed native write is reported: put and checkpoint resolve false",async()=>{
  const prefs=preferences({failSets:2});
  const b=loadBridge().FTWStoreBridge.backup(prefs);
  assert.equal(await b.put(saveText(1,1)),false);
  assert.equal(await b.checkpoint(saveText(2,2)),false);
  assert.equal(await b.checkpoint(saveText(3,3)),true,"works again once storage does");
  assert.equal(JSON.parse(prefs.data.get("ftw-save")).rev,3);
});
test("A checkpoint fails if native storage does not read back exactly what was written",async()=>{
  const prefs=preferences({corrupt:true});
  const b=loadBridge().FTWStoreBridge.backup(prefs);
  assert.equal(await b.checkpoint(saveText(4,4)),false);
});
test("Full-game purchase and restore never open the store when the save cannot be confirmed",async()=>{
  for(const action of ["purchase","restore"]){
    const store=controlledStore(),g=game({local:webStorage({"ftw-save":saveText(3,5)}),prefs:preferences({failSets:99}),store});
    await g.bootGame({});
    await within(g.storeAction(action));
    assert.deepEqual(store.calls.filter(c=>c!=="status"),[],action+" was not sent to the store");
    assert.match(g.els["unlock-status"].textContent,/could not be saved safely/);
  }
});
test("Gem purchases never open the store when the save cannot be confirmed; no 'not charged' promises",async()=>{
  const store=controlledStore(),g=game({local:webStorage({"ftw-save":saveText(3,5)}),prefs:preferences({failSets:99}),store});
  await g.bootGame({});
  await within(g.buyGemPack("ftw_gems_50"));
  assert.deepEqual(store.calls.filter(c=>c==="purchase"),[]);
  assert.ok(g.events.some(e=>e[0]==="toast"&&/could not be saved safely/.test(e[1])));
  assert.doesNotMatch(html,/not been charged|won't be charged|will not be charged/i);
});
test("Without the native save copy at all (plugin missing), the store is not opened",async()=>{
  const store=controlledStore(),g=game({local:webStorage({"ftw-save":saveText(3,5)}),store});
  await g.bootGame({});
  await within(g.storeAction("purchase"));
  assert.deepEqual(store.calls.filter(c=>c==="purchase"),[]);
});
test("When the save is confirmed, the checkpoint holds exactly the progress the player had",async()=>{
  const store=controlledStore(),prefs=preferences(),g=game({local:webStorage({"ftw-save":saveText(3,5)}),prefs,store});
  await g.bootGame({});
  const going=g.storeAction("purchase");
  await settle();
  assert.deepEqual(store.calls.filter(c=>c!=="status"),["purchase"]);
  const native=JSON.parse(prefs.data.get("ftw-save"));
  assert.equal(native.li,3);assert.ok(native.rev>5,"the checkpoint is newer than anything saved before");
  store.pending.find(p=>p.kind==="purchase").resolve({productId:FULL,verified:false,entitled:false,cancelled:true});
  await going;
});

/* ================= 3. Nothing saves before the saved game is loaded ================= */
test("Saves before the game has loaded its progress write nothing",()=>{
  const local=webStorage({"ftw-save":saveText(42,7)}),g=game({local});
  assert.equal(g.save(),null);
  assert.equal(savedLi(g),42,"the stored save is untouched");
  assert.equal(local.getItem("ftw-save-backup-v1"),null);
});
test("A store refresh that fires before boot (pageshow) waits, and cannot save default progress",async()=>{
  const store=controlledStore(),prefs=preferences();
  const local=webStorage({"ftw-save":saveText(42,7,{hard:false})});
  const g=game({local,prefs,store});
  const early=g.refreshStoreEntitlement();             // pageshow, before bootGame
  await settle();
  assert.deepEqual(store.calls,[],"the store is not even asked until progress is loaded");
  assert.equal(savedLi(g),42);
  await g.bootGame({});
  await settle();
  assert.ok(store.calls.length>=1);
  for(const p of store.pending.splice(0))p.resolve({productId:FULL,seq:1,verified:true,entitled:true,gemPacks:{},prices:{}});
  await within(early);await settle();
  assert.equal(g.get().li,42);assert.equal(savedLi(g),42);
});
test("Purchases attempted before boot are refused, not run against empty progress",async()=>{
  const store=controlledStore(),g=game({local:webStorage({"ftw-save":saveText(9,3)}),prefs:preferences(),store});
  assert.equal(await g.secureSave(),false);
  await within(g.storeAction("purchase"));
  assert.deepEqual(store.calls,[]);
  assert.equal(savedLi(g),9);
});

/* ================= 4. The demo fallback at launch never replaces the real saved position ================= */
test("Launch before the store answers: the demo shows a free level but the save keeps level, stage and Hard Mode",async()=>{
  const store=controlledStore(),prefs=preferences();
  // Puzzle 45, in the mini-game that follows it (campaign stage 50), in Hard Mode.
  assert.equal(BONUS.at(50).type,"bonus");assert.equal(BONUS.at(50).afterPuzzleIndex,44);
  const local=webStorage({"ftw-save":saveText(44,12,{cs:50,hard:true})});
  const g=game({local,prefs,store});
  await g.bootGame({});
  assert.equal(g.get().li,4,"the demo is showing level 5");
  assert.equal(g.get().hardOn,false);
  const saved=JSON.parse(local.getItem("ftw-save"));
  assert.deepEqual([saved.li,saved.cs,saved.hard],[44,50,true],"the save still holds the real position");
  g.save();                                              // any later save (a demo move, a prize) keeps it too
  assert.deepEqual((({li,cs,hard})=>[li,cs,hard])(JSON.parse(local.getItem("ftw-save"))),[44,50,true]);
  // The store confirms the purchase: back to the real level, stage and Hard Mode.
  store.pending.find(p=>p.kind==="status").resolve({productId:FULL,seq:1,verified:true,entitled:true,gemPacks:{},prices:{}});
  await settle();
  assert.equal(g.get().li,44);assert.equal(g.get().hardOn,true);assert.equal(g.get().campaignStage,50);
  assert.equal(g.get().heldPosition,null);
  const after=JSON.parse(local.getItem("ftw-save"));
  assert.deepEqual([after.li,after.cs,after.hard],[44,50,true]);
});
test("If the store never confirms (offline, or a cached 'not owned' answer), progress is still not overwritten",async()=>{
  for(const answer of [r=>r.reject(new Error("offline")),r=>r.resolve({productId:FULL,seq:1,verified:true,entitled:false,gemPacks:{},prices:{}})]){
    const store=controlledStore(),local=webStorage({"ftw-save":saveText(63,20,{hard:true})});
    const g=game({local,prefs:preferences(),store});
    await g.bootGame({});
    answer(store.pending.find(p=>p.kind==="status"));
    await settle();
    g.save();
    const saved=JSON.parse(local.getItem("ftw-save"));
    assert.deepEqual([saved.li,saved.cs,saved.hard],[63,stageOf(63),true]);
  }
});
test("A demo-range save is not held: nothing to protect, so play saves normally",async()=>{
  const store=controlledStore(),local=webStorage({"ftw-save":saveText(2,4,{hard:false})});
  const g=game({local,prefs:preferences(),store});
  await g.bootGame({});
  assert.equal(g.get().heldPosition,null);
  assert.equal(g.get().li,2);
});

/* ================= 5. Revisions decide which copy is newest, across all four copies ================= */
test("Launch picks the highest revision among all four copies, then repairs the others",async()=>{
  const prefs=preferences();prefs.data.set("ftw-save",saveText(8,20));          // native: newest (the purchase-sheet case)
  const local=webStorage({"ftw-save":saveText(1,10),"ftw-save-backup-v1":saveText(5,15)});
  const g=game({local,prefs});
  g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(g.get().li,8);
  assert.equal(JSON.parse(local.getItem("ftw-save")).li,8);
  assert.equal(JSON.parse(local.getItem("ftw-save-backup-v1")).li,8);
  assert.ok(g.get().saveRev>20,"new saves continue above the highest revision found");
  await settle();
  assert.equal(JSON.parse(prefs.data.get("ftw-save")).li,8);
});
test("Revision, not clock time: a newer revision wins even if its timestamp is older",async()=>{
  const local=webStorage({"ftw-save":saveText(2,3,{at:9e12}),"ftw-save-backup-v1":saveText(6,4,{at:1})});
  const r=await loadProgress(local).recover();
  assert.equal(r.source,"local-backup");assert.equal(JSON.parse(r.text).li,6);
});
test("Every copy is validated first: a damaged higher copy is skipped, never loaded or spread",async()=>{
  const prefs=preferences();prefs.data.set("ftw-save",'{"li":99,"rev":50');     // cut off mid-write
  const local=webStorage({"ftw-save":saveText(7,9)});
  const native=loadBridge().FTWStoreBridge.backup(prefs);
  const r=await loadProgress(local).recover(native);
  assert.equal(r.source,"primary");assert.equal(JSON.parse(r.text).li,7);
  await settle();
  assert.equal(JSON.parse(prefs.data.get("ftw-save")).li,7,"the damaged native copy is repaired from the valid one");
});
test("Legacy 1.0.0 saves (no revision) are kept on update; the web view's own copy wins a tie",async()=>{
  const legacy=JSON.stringify({cleared:{0:true,1:true},stars:{0:3},owned:{wolf:true},li:12,sv:2,cs:stageOf(12),hints:0,hard:false});
  const local=webStorage({"ftw-save":legacy,"ftw-save-backup-v1":JSON.stringify({cleared:{},li:3,sv:2})});
  const prefs=preferences();
  const g=game({local,prefs});
  await g.bootGame({});
  assert.equal(g.get().li,4,"demo view until the store answers");
  const saved=JSON.parse(local.getItem("ftw-save"));
  assert.equal(saved.li,12,"the 1.0.0 save's level is kept");
  assert.deepEqual(saved.cleared,{0:true,1:true});
  assert.ok(saved.rev>=1,"from now on it carries a revision");
});
test("A fresh install starts at revision 1 and writes nothing until there is something to save",async()=>{
  const local=webStorage(),g=game({local,prefs:preferences()});
  await g.bootGame({});
  assert.equal(g.get().li,0);
  assert.equal(JSON.parse(local.getItem("ftw-save")).rev,1);
});

/* ================= 6. Store answers are serialized and stale ones ignored ================= */
test("The store bridge runs one store call at a time and numbers the answers in order",async()=>{
  const w=loadBridge();let active=0,max=0;
  const slow=ms=>new Promise(r=>setTimeout(r,ms));
  const info={entitlements:{active:{}},nonSubscriptionTransactions:[]};
  const plugin={
    configure:async()=>{},getProducts:async()=>({products:[{identifier:"ftw_gems_50",priceString:"$0.99"}]}),
    getCustomerInfo:async()=>{active++;max=Math.max(max,active);await slow(20);active--;return{customerInfo:info};},
    purchaseStoreProduct:async()=>{active++;max=Math.max(max,active);await slow(5);active--;
      info.nonSubscriptionTransactions.push({productIdentifier:"ftw_gems_50",transactionIdentifier:"t1"});return{customerInfo:info};},
    restorePurchases:async()=>({customerInfo:info})
  };
  const s=w.FTWStoreBridge.create(plugin,"appl_examplekey",w.FTWCatalog);
  const [a,b]=await Promise.all([s.status(FULL),s.purchase("ftw_gems_50")]);
  assert.equal(max,1,"never two store calls at once");
  assert.ok(b.seq>a.seq);
  assert.equal(b.gemPacks.ftw_gems_50,1);
});
test("A stale store answer cannot take back gems a newer answer already granted",async()=>{
  const g=game();
  assert.equal(g.acceptGemPacks({verified:true,seq:5,gemPacks:{ftw_gems_50:2},prices:{}}),true);
  assert.equal(g.storeGemCredits(),100);
  assert.equal(g.acceptGemPacks({verified:true,seq:4,gemPacks:{},prices:{}}),false,"older answer ignored");
  assert.equal(g.acceptGemPacks({verified:true,seq:6,gemPacks:{ftw_gems_50:1},prices:{}}),true);
  assert.equal(g.storeGemCredits(),100,"a newer but cached answer with fewer packs does not lower the count");
  g.acceptGemPacks({verified:true,seq:7,gemPacks:{ftw_gems_50:3,ftw_gems_150:1},prices:{}});
  assert.equal(g.storeGemCredits(),300);
  assert.equal(g.acceptGemPacks({verified:false,seq:8,gemPacks:{ftw_gems_400:9}}),false,"unverified answers add nothing");
});
test("A slow launch status check that finishes after a gem purchase does not undo it",async()=>{
  const store=controlledStore(),g=game({local:webStorage({"ftw-save":saveText(3,5)}),prefs:preferences(),store});
  await g.bootGame({});
  const buying=g.buyGemPack("ftw_gems_150");
  await settle();
  store.pending.find(p=>p.kind==="purchase").resolve({productId:"ftw_gems_150",seq:2,verified:true,entitled:false,gemPacks:{ftw_gems_150:1},prices:{}});
  await buying;
  assert.equal(g.storeGemCredits(),150);
  store.pending.find(p=>p.kind==="status").resolve({productId:FULL,seq:1,verified:true,entitled:false,gemPacks:{},prices:{}});
  await settle();
  assert.equal(g.storeGemCredits(),150);
});

/* ================= Board size ================= */
test("The board re-fits when the space around it changes, and only while the game screen is showing",()=>{
  const block=between("let stageSeen=\"\";","/* ---------- gems, prizes");
  assert.match(block,/new ResizeObserver\(/);
  assert.match(block,/\.observe\(castle\.parentElement\)/);
  // Checked both when the size changes and again when the debounced re-fit runs (the screen may have changed in between).
  const timer=block.slice(block.indexOf("setTimeout("));
  assert.match(timer,/if\(!lv\|\|\$\("game"\)\.hidden\)return;/);
  // Run it: a resize, then the game screen hides before the timer fires, then shows again.
  const calls=[],timers=[];let observed=null;
  const parent={clientWidth:300,clientHeight:500},game={hidden:false};
  const RO=class{constructor(cb){observed=cb;}observe(){}};
  vm.runInNewContext(`let rz=0;`+block,{
    window:{ResizeObserver:RO},ResizeObserver:RO,castle:{parentElement:parent},
    lv:{},$:()=>game,setSize:()=>calls.push("fit"),renderBg:()=>{},
    clearTimeout:()=>{},setTimeout:f=>{timers.push(f);return timers.length;}
  });
  observed();game.hidden=true;timers.pop()();
  assert.deepEqual(calls,[],"no re-fit while the game screen is hidden");
  game.hidden=false;observed();timers.pop()();
  assert.deepEqual(calls,["fit"]);
});
