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
/* The code under test waits seconds in places (read timeouts, retries, the lock's Reload button). Here every wait is cut
   to at most 20 ms, so the same paths run quickly. */
let timersStopped=false;
const fastTimeout=(f,ms)=>timersStopped?null:setTimeout(f,Math.min(ms||0,20));
// A failing test can leave a game retrying in the background; stop every game's timers when the file is done, so a
// regression shows up as a failure instead of a test run that never ends.
test.after(()=>{timersStopped=true;});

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
    failGets:opts.failGets||0,hangGets:!!opts.hangGets,gets:0,
    get({key}){
      prefs.gets++;
      if(prefs.hangGets)return new Promise(()=>{});                       // never answers
      if(prefs.failGets>0){prefs.failGets--;return Promise.reject(new Error("Preferences unavailable"));}
      return Promise.resolve({value:data.has(key)?data.get(key):null});
    }
  };
  return prefs;
}
function loadBridge(){
  const window={};
  vm.runInNewContext(read("store-catalog-v1.js")+read("store-bridge-v1.js"),{window});
  return window;
}
function loadProgress(local,indexedDB=null,extra={}){
  const host=Object.assign({localStorage:local,indexedDB},extra);
  vm.runInNewContext(read("progress-store-v1.js"),{window:host,console:{warn(){}},setTimeout:fastTimeout,clearTimeout});
  return host.FTWProgress;
}
/* A small IndexedDB: one database, one object store, asynchronous like the real one. Opens, reads and writes can be made
   to fail (`failOpen`, `failGet`, `failPut` count down) or never answer (`hangGet`). */
function fakeIndexedDB(){
  const st={data:new Map(),created:false,failOpen:0,failGet:0,failPut:0,hangGet:false,opens:0,gets:0,puts:0};
  const soon=f=>setTimeout(f,1);
  const db={
    objectStoreNames:{contains:()=>st.created},createObjectStore(){st.created=true;},close(){},
    transaction(){
      const tx={};
      const store={
        get(k){const r={};st.gets++;soon(()=>{
          if(st.hangGet)return;
          if(st.failGet>0){st.failGet--;r.error=new Error("read failed");if(r.onerror)r.onerror();if(tx.onabort)tx.onabort();return;}
          r.result=st.data.get(k);if(r.onsuccess)r.onsuccess();if(tx.oncomplete)tx.oncomplete();});return r;},
        put(v,k){st.puts++;soon(()=>{
          if(st.failPut>0){st.failPut--;if(tx.onerror)tx.onerror();return;}
          st.data.set(k,v);if(tx.oncomplete)tx.oncomplete();});},
        delete(k){soon(()=>{st.data.delete(k);if(tx.oncomplete)tx.oncomplete();});}
      };
      tx.objectStore=()=>store;return tx;
    }
  };
  return{st,open(){const req={};st.opens++;soon(()=>{
    if(st.failOpen>0){st.failOpen--;if(req.onerror)req.onerror();return;}
    req.result=db;if(!st.created&&req.onupgradeneeded)req.onupgradeneeded();if(req.onsuccess)req.onsuccess();});return req;}};
}
const BONUS=(()=>{const w={};vm.runInNewContext(read("bonus-levels-v1.js"),{window:w});return w.FTWBonus;})();
const stageOf=li=>BONUS.puzzleStage(li).number;
/* A save as the game writes it (1.0.1: every field, plus rev). With rev null, a 1.0.0-style save without one. */
const saveText=(li,rev,extra={})=>JSON.stringify(Object.assign(
  {cleared:{0:true},stars:{},owned:{wolf:true},worn:{},gemUnlocked:{},bs:{},lg:0,sv:2,cs:stageOf(li),hints:0,hp:{},dd:{},seen:{},li,hard:false},
  rev==null?{}:{rev},extra));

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
  between("let redeemRelease = null;","\n"),
  between("let redeemSheetSettled","\n"),
  ...["ownsFullGame","hasFullAccess","stageForPuzzle","canEnterBonus","canPlay","nativeStore","storeGemCredits",
      "acceptGemPacks","noteStore","acceptEntitlement","placeAt","resumeUnlockedPlay","refreshStoreEntitlement",
      "storeAction","buyGemPack","secureSave","save","writeSave","start","bootGame","recheckProgress",
      "storeLocked","storeIdle","lockForStore","finishBonusStage","saveWarning","listenForStoreChanges","storeChanged","redeemOfferCode",
      "endRedeem","redeemWindowClosed"].map(fn),
  between("const SAVE_NOT_CONFIRMED","\n")
].join("\n");
assert.match(GAME,/let lastStoreSeq = 0;/);

/* A game with everything except the functions above stubbed. `seed`: the four save copies. `store`: the native store. */
function game({local=webStorage(),prefs=null,store=null,idb=null}={}){
  const window={localStorage:local,indexedDB:idb};
  vm.runInNewContext(read("store-catalog-v1.js")+read("bonus-levels-v1.js")+read("store-bridge-v1.js"),{window});
  if(prefs)window.FTWNativeSave=window.FTWStoreBridge.backup(prefs);
  if(store)window.FeedTheWolfStore=store;
  vm.runInNewContext(read("progress-store-v1.js"),{window,console:{warn(){}},setTimeout:fastTimeout,clearTimeout});
  const events=[],els={},page={reloads:0,bodyClasses:new Set()};
  const ctx={window,localStorage:local,console:{warn(){}},events,setTimeout:fastTimeout,clearTimeout,
    location:{reload(){page.reloads++;events.push(["reload"]);}},
    document:{body:{classList:{add:c=>page.bodyClasses.add(c),remove:c=>page.bodyClasses.delete(c)}}},
    $:id=>els[id]||(els[id]={id,textContent:"",hidden:["store-lock","store-lock-reload","store-lock-done","save-warning"].includes(id),disabled:false}),els};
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
      storeLocked,lockForStore,finishBonusStage,redeemOfferCode,storeChanged,redeemWindowClosed,
      get:()=>({li,campaignStage,hardOn,fullGame,progressReady,heldPosition,saveRev,nativeGemPacks,gems,reloadPending,owned,bonusResults,storeBusy,redeeming:!!redeemRelease,hints,stars:Object.keys(stars).length}),
      set:o=>{if("li" in o)li=o.li;if("fullGame" in o)fullGame=o.fullGame;if("hardOn" in o)hardOn=o.hardOn;if("owned" in o)owned=o.owned;}};`,ctx);
  return Object.assign(ctx.api,{events,els,local,window,page,locked:()=>!ctx.$("store-lock").hidden});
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

/* ======================================================================================================================
   Re-audit of e91426f
   ====================================================================================================================== */
const rev=t=>JSON.parse(t).rev;
const ENTITLED=(seq)=>({productId:FULL,seq,verified:true,entitled:true,gemPacks:{},prices:{}});

/* ================= Blocker 1: a copy that cannot be read is not a missing copy ================= */
test("Native read fails at launch: nothing is overwritten, nothing saves, and the newer copy loads once it can be read",async()=>{
  // The audit's case: web view at revision 10 (Level 1), native at revision 20 (Level 8 + Frog), Preferences.get failing.
  const prefs=preferences();prefs.data.set("ftw-save",saveText(7,20,{owned:{wolf:true,frog:true}}));
  prefs.failGets=1e9;
  const primary=saveText(0,10),local=webStorage({"ftw-save":primary,"ftw-save-backup-v1":primary});
  const g=game({local,prefs,store:controlledStore()});g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(g.get().li,0,"shows the newest copy it could read");
  assert.equal(rev(prefs.data.get("ftw-save")),20,"the native copy is not overwritten");
  assert.equal(local.getItem("ftw-save"),primary,"nor is anything else");
  assert.ok(prefs.log.length===0,"no native write at all");
  assert.equal(g.save(),null,"saving is blocked");
  assert.equal(await g.secureSave(),false,"so is any purchase or restore");
  assert.equal(g.els["save-warning"].hidden,false,"a note stays on screen while saving is blocked");
  assert.match(g.els["save-warning"].textContent,/isn't being saved/);
  await tick(120);                                         // retries keep failing: still nothing written
  assert.equal(rev(prefs.data.get("ftw-save")),20);assert.equal(local.getItem("ftw-save"),primary);assert.equal(g.page.reloads,0);
  prefs.failGets=0;                                        // native storage answers again
  await tick(150);
  assert.equal(g.page.reloads,1,"the game reloads to load the newer copy");
  assert.equal(g.get().reloadPending,true);assert.equal(g.save(),null,"and saves nothing before it does");
  assert.equal(rev(prefs.data.get("ftw-save")),20);
  assert.equal(rev(local.getItem("ftw-save")),20,"the web copy was repaired from the newest one");
  const after=game({local,prefs});after.set({fullGame:true});              // the reload
  await after.bootGame({});
  assert.equal(after.get().li,7);assert.equal(after.get().owned.frog,true);
  assert.ok(after.get().saveRev>20);
});
test("A native read that never answers times out as a failure, never as missing",async()=>{
  const prefs=preferences();prefs.data.set("ftw-save",saveText(7,20));prefs.hangGets=true;
  const local=webStorage({"ftw-save":saveText(0,10)});
  const progress=loadProgress(local,null);
  const native=loadBridge().FTWStoreBridge.backup(prefs);
  const r=await progress.recover(native,{attempts:2,timeout:10,retryDelay:1});
  assert.equal(r.uncertain,true);assert.deepEqual([...r.failed],["native"]);
  assert.equal(progress.blocked(),true);
  assert.equal(rev(prefs.data.get("ftw-save")),20);assert.equal(rev(local.getItem("ftw-save")),10);
  prefs.hangGets=false;
  const again=await progress.recover(native);
  assert.equal(again.uncertain,undefined);assert.equal(again.source,"native");assert.equal(rev(local.getItem("ftw-save")),20);
  assert.equal(progress.blocked(),true,"saving stays blocked until the game has dealt with the newer copy");
  progress.resume();assert.equal(progress.blocked(),false);
});
test("When the retry finds the copy already loaded is the newest, saving resumes with everything done since",async()=>{
  const prefs=preferences();prefs.data.set("ftw-save",saveText(2,5));prefs.failGets=1e9;
  const local=webStorage({"ftw-save":saveText(3,9)});
  const g=game({local,prefs});g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(g.save(),null);
  g.set({li:3,owned:{wolf:true,fox:true}});               // played on while saving was blocked
  prefs.failGets=0;await tick(150);
  assert.equal(g.page.reloads,0);
  const saved=JSON.parse(local.getItem("ftw-save"));
  assert.equal(saved.owned.fox,true,"the blocked progress is saved now");assert.ok(saved.rev>9);
  await tick(20);assert.equal(JSON.parse(prefs.data.get("ftw-save")).owned.fox,true);
});
test("IndexedDB read failure: same protection, no overwrite until it can be read",async()=>{
  const idb=fakeIndexedDB();idb.st.created=true;idb.st.data.set("latest",saveText(7,20,{owned:{wolf:true,frog:true}}));
  idb.st.failGet=1e9;
  const primary=saveText(0,10),local=webStorage({"ftw-save":primary,"ftw-save-idb-v1":"1"});
  const g=game({local,idb});g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(g.get().li,0);assert.equal(g.save(),null);
  assert.equal(rev(idb.st.data.get("latest")),20,"the IndexedDB copy is not overwritten");
  assert.equal(local.getItem("ftw-save"),primary);assert.equal(idb.st.puts,0);
  idb.st.failGet=0;await tick(150);
  assert.equal(g.page.reloads,1);
  const after=game({local,idb});after.set({fullGame:true});await after.bootGame({});
  assert.equal(after.get().li,7);assert.equal(after.get().owned.frog,true);
});
test("An IndexedDB that fails to open is a failed read; only a browser with no IndexedDB counts as having no copy",async()=>{
  const failing=fakeIndexedDB();failing.st.failOpen=1e9;
  const r1=await loadProgress(webStorage({"ftw-save":saveText(1,4)}),failing).recover(null,{attempts:2,retryDelay:1});
  assert.equal(r1.uncertain,true);assert.deepEqual([...r1.failed],["browser-backup"]);
  const local=webStorage({"ftw-save":saveText(1,4)});
  const g=game({local});g.set({fullGame:true});                   // indexedDB: null, as on a browser without it
  await g.bootGame({});
  assert.ok(rev(local.getItem("ftw-save"))>4,"no IndexedDB at all: play saves normally");
});
test("A real comparison of all four copies, IndexedDB included: the highest revision wins and every copy is repaired",async()=>{
  const idb=fakeIndexedDB();idb.st.created=true;idb.st.data.set("latest",saveText(9,25,{owned:{wolf:true,owl:true}}));
  const prefs=preferences();prefs.data.set("ftw-save",saveText(8,20));
  const local=webStorage({"ftw-save":saveText(6,10),"ftw-save-backup-v1":saveText(7,15),"ftw-save-idb-v1":"1"});
  const g=game({local,prefs,idb});g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(g.get().li,9);assert.equal(g.get().owned.owl,true);
  await tick(30);
  const newest=g.get().saveRev;assert.ok(newest>25);
  for(const [where,text] of [["primary",local.getItem("ftw-save")],["second copy",local.getItem("ftw-save-backup-v1")],
    ["native",prefs.data.get("ftw-save")],["IndexedDB",idb.st.data.get("latest")]]){
    assert.equal(JSON.parse(text).li,9,where+" holds the winner");assert.equal(rev(text),newest,where+" is up to date");
  }
});

/* ================= Blocker 2: nothing changes progress while a purchase or restore is with the store ================= */
test("During a purchase nothing else can change saved progress; the change is saved after the store answers",async()=>{
  const store=controlledStore(),prefs=preferences(),local=webStorage({"ftw-save":saveText(6,30)});
  const g=game({local,prefs,store});g.set({fullGame:true});
  await g.bootGame({});
  store.pending.shift().resolve(ENTITLED(1));await settle();
  const buying=g.buyGemPack("ftw_gems_50");await settle();
  assert.ok(store.calls.includes("purchase"));
  assert.equal(g.locked(),true,"the screen is covered");assert.ok(g.page.bodyClasses.has("store-locked"));
  const checkpoint=local.getItem("ftw-save");
  assert.equal(prefs.data.get("ftw-save"),checkpoint,"the checkpoint is what native storage holds");
  g.set({owned:{wolf:true,frog:true},li:7});              // e.g. a timer or a stray call tries to change progress
  assert.equal(g.save(),null);
  await tick(20);
  assert.equal(local.getItem("ftw-save"),checkpoint,"nothing past the checkpoint is written");
  assert.equal(prefs.data.get("ftw-save"),checkpoint);
  store.pending.find(p=>p.kind==="purchase").resolve({productId:"ftw_gems_50",seq:2,verified:true,entitled:false,gemPacks:{ftw_gems_50:1},prices:{}});
  await buying;
  assert.equal(g.locked(),false);assert.equal(g.storeLocked(),false);assert.ok(!g.page.bodyClasses.has("store-locked"));
  const after=JSON.parse(local.getItem("ftw-save"));
  assert.equal(after.owned.frog,true);assert.ok(after.rev>rev(checkpoint));
});
test("The lock is released on every way out of a purchase or restore",async()=>{
  const outcomes={
    "save not confirmed":(g,store,prefs)=>{prefs.failSets=99;},
    "store error":(g,store)=>{store.next=p=>p.reject(new Error("network"));},
    "cancelled":(g,store)=>{store.next=p=>p.resolve({productId:p.productId,seq:5,verified:false,entitled:false,cancelled:true});},
    "not owned":(g,store)=>{store.next=p=>p.resolve({productId:p.productId,seq:5,verified:true,entitled:false,gemPacks:{},prices:{}});},
    "success":(g,store)=>{store.next=p=>p.resolve(p.productId===FULL?ENTITLED(5):{productId:p.productId,seq:5,verified:true,entitled:false,gemPacks:{[p.productId]:1},prices:{}});}
  };
  for(const [name,setup] of Object.entries(outcomes)){
    for(const flow of [g=>g.storeAction("purchase"),g=>g.storeAction("restore"),g=>g.buyGemPack("ftw_gems_150")]){
      const store=controlledStore(),prefs=preferences(),g=game({local:webStorage({"ftw-save":saveText(3,5)}),prefs,store});
      await g.bootGame({});await settle();
      setup(g,store,prefs);
      const running=flow(g);await settle();
      const asked=store.pending.find(p=>p.kind!=="status");
      if(asked&&store.next)store.next(asked);
      await within(running,200);
      assert.equal(g.storeLocked(),false,name+": lock released");
      assert.equal(g.els["store-lock"].hidden,true,name+": cover hidden");
      assert.ok(!g.page.bodyClasses.has("store-locked"),name);
    }
  }
});
test("Taps, clicks and keys are stopped while the store lock is on (except its Reload button)",()=>{
  const block=between('for (const type of ["pointerdown"','$("store-lock-reload").addEventListener');
  const listeners=[];let locked=false;
  vm.runInNewContext(block,{window:{addEventListener:(type,fn,opts)=>listeners.push({type,fn,opts})},storeLocked:()=>locked});
  const types=listeners.map(l=>l.type);
  for(const t of ["pointerdown","touchstart","click","keydown","submit"])assert.ok(types.includes(t),t+" is covered");
  assert.ok(listeners.every(l=>l.opts&&l.opts.capture===true),"stopped before any game handler sees them");
  const fire=(type,onReload=false)=>{
    const e={type,target:{closest:sel=>onReload&&sel==="#store-lock-reload"?{}:null},stopped:0,prevented:0,
      stopImmediatePropagation(){this.stopped++;},preventDefault(){this.prevented++;}};
    for(const l of listeners)if(l.type===type)l.fn(e);return e;
  };
  assert.equal(fire("click").stopped,0,"not locked: untouched");
  locked=true;
  for(const t of ["pointerdown","click","keydown","touchend"]){const e=fire(t);assert.ok(e.stopped&&e.prevented,t+" stopped");}
  assert.equal(fire("click",true).stopped,0,"the Reload button still works");
});
test("A store refresh that answers during a purchase is applied only after the purchase finishes",async()=>{
  const store=controlledStore(),prefs=preferences();
  const local=webStorage({"ftw-save":saveText(44,12,{cs:50,hard:true})});
  const g=game({local,prefs,store});
  await g.bootGame({});await settle();
  assert.equal(g.get().li,4);
  const status=store.pending.find(p=>p.kind==="status");
  const buying=g.storeAction("purchase");await settle();
  const loadsBefore=g.events.filter(e=>e[0]==="load").length;
  status.resolve(ENTITLED(1));await settle();             // the launch check answers while the store sheet is up
  assert.equal(g.events.filter(e=>e[0]==="load").length,loadsBefore,"no navigation while locked");
  assert.equal(g.get().li,4);assert.equal(g.get().fullGame,false);
  store.pending.find(p=>p.kind==="purchase").resolve(ENTITLED(2));
  await buying;await settle();
  assert.equal(g.storeLocked(),false);
  assert.equal(g.get().li,44);assert.equal(g.get().campaignStage,50);assert.equal(g.get().hardOn,true);
});
test("A timed mini-game that ends behind the store sheet is finished only after the store answers",async()=>{
  const g=game({local:webStorage({"ftw-save":saveText(44,12)}),prefs:preferences()});g.set({fullGame:true});
  await g.bootGame({});
  const release=g.lockForStore();
  g.finishBonusStage(BONUS.at(50),true);await settle();
  assert.equal(g.get().bonusResults[50],undefined,"nothing changes while locked");
  release();release();                                     // releasing twice is harmless
  await settle();
  assert.equal(g.get().bonusResults[50],"win");
});

/* ================= Re-audit of e47c436: the two exact cases ================= */
test("Bridge: only an explicit {value: null} from Preferences means 'no copy'; anything else is a failed read",async()=>{
  const answers=[[{value:null},"missing"],[{value:"{}"},"ok"],[{},"error"],[{value:undefined},"error"],[{value:5},"error"],
    [null,"error"],[undefined,"error"],["text","error"]];
  for(const [answer,status] of answers){
    const b=loadBridge().FTWStoreBridge.backup({set:async()=>{},get:async()=>answer});
    assert.equal((await b.read()).status,status,JSON.stringify(answer===undefined?"undefined":answer));
  }
});
test("Preferences.get answering {} does not let primary revision 10 overwrite native revision 20",async()=>{
  const prefs=preferences();prefs.data.set("ftw-save",saveText(7,20,{owned:{wolf:true,frog:true}}));
  const realGet=prefs.get;let empty=true;
  prefs.get=o=>empty?Promise.resolve({}):realGet(o);         // the plugin answers an empty object
  const primary=saveText(0,10),local=webStorage({"ftw-save":primary});
  const g=game({local,prefs});g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(rev(prefs.data.get("ftw-save")),20,"native revision 20 is not overwritten");
  assert.equal(local.getItem("ftw-save"),primary);assert.equal(g.save(),null);
  assert.equal(g.els["save-warning"].hidden,false);
  empty=false;await tick(150);                               // a real answer arrives on a later check
  assert.equal(g.page.reloads,1);assert.equal(rev(local.getItem("ftw-save")),20);
  const after=game({local,prefs});after.set({fullGame:true});await after.bootGame({});
  assert.equal(after.get().li,7);assert.equal(after.get().owned.frog,true);
});
test("IndexedDB revision 20, primary revision 10, no marker, first open fails and the next succeeds: revision 20 wins",async()=>{
  const idb=fakeIndexedDB();idb.st.created=true;idb.st.data.set("latest",saveText(7,20,{owned:{wolf:true,frog:true}}));
  idb.st.failOpen=1;
  const primary=saveText(0,10),local=webStorage({"ftw-save":primary});
  assert.equal(local.getItem("ftw-save-idb-v1"),null,"a 1.0.0 device: no marker");
  const r=await loadProgress(local,idb).recover(null,{retryDelay:1});
  assert.equal(r.uncertain,undefined);assert.equal(r.source,"browser-backup");assert.equal(r.rev,20);
  assert.equal(rev(idb.st.data.get("latest")),20,"never overwritten with revision 10");
  assert.equal(rev(local.getItem("ftw-save")),20,"the primary copy is repaired from it");
  // Through the game: an open that keeps failing blocks saving until it succeeds, then revision 20 loads.
  const idb2=fakeIndexedDB();idb2.st.created=true;idb2.st.data.set("latest",saveText(7,20,{owned:{wolf:true,frog:true}}));
  idb2.st.failOpen=1e9;
  const local2=webStorage({"ftw-save":primary});
  const g=game({local:local2,idb:idb2});g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(g.save(),null);assert.equal(rev(idb2.st.data.get("latest")),20);assert.equal(idb2.st.puts,0);
  idb2.st.failOpen=0;await tick(150);
  assert.equal(g.page.reloads,1);
  const after=game({local:local2,idb:idb2});after.set({fullGame:true});await after.bootGame({});
  assert.equal(after.get().li,7);assert.equal(after.get().owned.frog,true);
});
test("The note at the bottom of the screen goes away once every copy can be read and saving resumes",async()=>{
  const prefs=preferences();prefs.data.set("ftw-save",saveText(2,5));prefs.failGets=1e9;
  const g=game({local:webStorage({"ftw-save":saveText(3,9)}),prefs});g.set({fullGame:true});
  await g.bootGame({});
  assert.equal(g.els["save-warning"].hidden,false);
  prefs.failGets=0;await tick(150);
  assert.equal(g.els["save-warning"].hidden,true);assert.equal(g.page.reloads,0);
});

/* ================= Validation and import ================= */
test("Saves with a revision must be whole; 1.0.0 saves keep the older check",()=>{
  const p=loadProgress(webStorage());
  assert.ok(p.parse(saveText(5,3)));
  assert.ok(p.parse(JSON.stringify({cleared:{},li:5})),"a minimal 1.0.0 save still loads");
  const bad={"rev 0":{rev:0},"rev as text":{rev:"20"},"fractional rev":{rev:1.5},"level 101":{li:100},"no stars":{stars:undefined},
    "owned as array":{owned:[]},"hard as text":{hard:"yes"},"stage 0":{cs:0},"negative hints":{hints:-1},"not sv 2":{sv:1}};
  for(const [name,change] of Object.entries(bad)){
    const s=JSON.parse(saveText(5,3));Object.assign(s,change);for(const k in change)if(change[k]===undefined)delete s[k];
    assert.equal(p.parse(JSON.stringify(s)),null,name+" is rejected");
  }
});
test("Importing a save outranks all four copies, and refuses if one cannot be read",async()=>{
  const idb=fakeIndexedDB();idb.st.created=true;idb.st.data.set("latest",saveText(2,40));
  const prefs=preferences();prefs.data.set("ftw-save",saveText(2,30));
  const native=loadBridge().FTWStoreBridge.backup(prefs);
  const local=webStorage({"ftw-save":saveText(2,10),"ftw-save-backup-v1":saveText(2,12),"ftw-save-idb-v1":"1"});
  const p=loadProgress(local,idb,{FTWNativeSave:native});
  await p.replace(saveText(9,5));
  assert.equal(rev(local.getItem("ftw-save")),41);assert.equal(JSON.parse(local.getItem("ftw-save")).li,9);
  assert.equal(rev(prefs.data.get("ftw-save")),41);
  await tick(20);assert.equal(rev(idb.st.data.get("latest")),41);
  prefs.failGets=1;
  const before=local.getItem("ftw-save");
  await assert.rejects(()=>p.replace(saveText(3,1)),/could not be checked/);
  assert.equal(local.getItem("ftw-save"),before,"nothing written");
});

/* ======================================================================================================================
   Offer codes (free full game for friends and family) and the store-change listener
   ====================================================================================================================== */
function codeStore(){
  const s=controlledStore();s.listeners=[];s.redeemed=0;
  s.redeemAnswer=()=>Promise.resolve({seq:9});              // Apple's call: by default it resolves once the window is up
  s.redeemCode=()=>{s.calls.push("redeem");s.redeemed++;return s.redeemAnswer();};
  s.onChange=cb=>{s.listeners.push(cb);return Promise.resolve(true);};
  s.emit=r=>s.listeners.forEach(cb=>cb(r));
  return s;
}
test("Bridge: Apple's code sheet is offered on iPhone only, one store call at a time",async()=>{
  const w=loadBridge(),order=[];
  const plugin={configure:async()=>{},getProducts:async()=>({products:[]}),
    getCustomerInfo:async()=>{order.push("status");await tick(10);return{customerInfo:{entitlements:{active:{}}}};},
    presentCodeRedemptionSheet:async()=>{order.push("sheet");}};
  const ios=w.FTWStoreBridge.create(plugin,"appl_examplekey",w.FTWCatalog,"ios");
  assert.equal(typeof ios.redeemCode,"function");
  await Promise.all([ios.status(FULL),ios.redeemCode()]);
  assert.deepEqual(order,["status","sheet"],"the sheet waits for the store call before it");
  assert.equal(w.FTWStoreBridge.create(plugin,"goog_examplekey",w.FTWCatalog,"android").redeemCode,undefined);
  assert.equal(w.FTWStoreBridge.create({...plugin,presentCodeRedemptionSheet:undefined},"appl_examplekey",w.FTWCatalog,"ios").redeemCode,undefined);
});
test("Bridge: store changes made outside the game arrive as numbered, verified answers",async()=>{
  const w=loadBridge();let listener=null;
  const plugin={configure:async()=>{},getProducts:async()=>({products:[]}),getCustomerInfo:async()=>({customerInfo:{entitlements:{active:{}}}}),
    addCustomerInfoUpdateListener:async cb=>{listener=cb;return"id1";}};
  const s=w.FTWStoreBridge.create(plugin,"appl_examplekey",w.FTWCatalog,"ios"),got=[];
  assert.equal(await s.onChange(r=>got.push(r)),true);
  const before=await s.status(FULL);
  listener({entitlements:{active:{full_game:{isActive:true}}},nonSubscriptionTransactions:[]});
  assert.equal(got.length,1);
  assert.equal(got[0].verified,true);assert.equal(got[0].entitled,true);assert.equal(got[0].productId,FULL);
  assert.ok(got[0].seq>before.seq);
  listener(null);assert.equal(got[1].verified,false,"an empty update grants nothing");
  const old=w.FTWStoreBridge.create({...plugin,addCustomerInfoUpdateListener:undefined},"appl_examplekey",w.FTWCatalog,"ios");
  assert.equal(await old.onChange(()=>{}),false);
});
test("Redeeming a code: checkpoint first, screen locked while Apple's sheet opens, game unlocks when Apple confirms",async()=>{
  const store=codeStore(),prefs=preferences(),local=webStorage({"ftw-save":saveText(4,8)});
  const g=game({local,prefs,store});
  await g.bootGame({});await settle();
  assert.equal(store.listeners.length,1,"the game listens for store changes from launch");
  const redeeming=g.redeemOfferCode();
  assert.equal(g.storeLocked(),true);
  await redeeming;
  assert.deepEqual(store.calls.filter(c=>c!=="status"),["redeem"]);
  assert.equal(rev(prefs.data.get("ftw-save")),rev(local.getItem("ftw-save")),"native storage held the save before the sheet");
  assert.equal(g.storeLocked(),true,"still locked: Apple's window is open");
  assert.match(g.els["store-lock-text"].textContent,/Enter your code/);assert.equal(g.els["store-lock-done"].hidden,false);
  store.emit(ENTITLED(10));await settle();                  // Apple confirmed the code
  assert.equal(g.storeLocked(),true,"a store report is not proof the window is closed");assert.equal(g.get().fullGame,false);
  g.redeemWindowClosed();await settle();                    // the player is back and taps Back to the game
  assert.equal(g.storeLocked(),false);assert.equal(g.get().fullGame,true);
});
test("Redeeming a code never opens Apple's sheet when the save cannot be confirmed",async()=>{
  const store=codeStore(),g=game({local:webStorage({"ftw-save":saveText(4,8)}),prefs:preferences({failSets:99}),store});
  await g.bootGame({});await settle();
  await within(g.redeemOfferCode());
  assert.equal(store.redeemed,0);assert.equal(g.storeLocked(),false);assert.equal(g.get().storeBusy,false);
  assert.match(g.els["unlock-status"].textContent,/could not be saved safely/);
});
test("A code redeemed in the App Store app while the game shows the demo unlocks it and returns the player to their level",async()=>{
  const store=codeStore(),prefs=preferences();
  const local=webStorage({"ftw-save":saveText(30,14,{hard:true})});
  const g=game({local,prefs,store});
  const early=g.storeChanged(ENTITLED(3));                 // an update before the game has loaded its progress
  await settle();
  assert.equal(g.get().fullGame,false,"waits for progress to load");
  assert.equal(JSON.parse(local.getItem("ftw-save")).li,30,"and writes nothing");
  await g.bootGame({});await within(early);await settle();
  assert.equal(g.get().fullGame,true);assert.equal(g.get().li,30);assert.equal(g.get().hardOn,true);
  // The usual order: the game is up showing the demo, then the code is confirmed.
  const store2=codeStore(),local2=webStorage({"ftw-save":saveText(30,14,{hard:true})});
  const g2=game({local:local2,prefs:preferences(),store:store2});
  await g2.bootGame({});await settle();
  assert.equal(g2.get().li,4,"demo view");assert.equal(JSON.parse(local2.getItem("ftw-save")).li,30);
  store2.emit(ENTITLED(4));await settle();
  assert.equal(g2.get().li,30);assert.equal(g2.get().hardOn,true);
  assert.equal(JSON.parse(local2.getItem("ftw-save")).li,30);
});
test("A store change that arrives during a purchase waits until the purchase has finished",async()=>{
  const store=codeStore(),prefs=preferences(),g=game({local:webStorage({"ftw-save":saveText(3,5)}),prefs,store});
  await g.bootGame({});await settle();
  const buying=g.buyGemPack("ftw_gems_50");await settle();
  store.emit({productId:FULL,seq:20,verified:true,entitled:false,gemPacks:{ftw_gems_400:1},prices:{}});await settle();
  assert.equal(g.storeGemCredits(),0,"nothing applied while locked");
  store.pending.find(p=>p.kind==="purchase").resolve({productId:"ftw_gems_50",seq:21,verified:true,entitled:false,gemPacks:{ftw_gems_50:1},prices:{}});
  await buying;await settle();
  assert.equal(g.storeGemCredits(),50,"the purchase's own answer is taken; the older change is not applied over it");
});
test("The code button is on the unlock screen, hidden unless Apple's sheet is available",()=>{
  assert.match(html,/<button class="linkish" id="unlock-redeem" type="button" hidden>Have a code\? Redeem it<\/button>/);
  assert.match(html,/\$\("unlock-redeem"\)\.hidden = !\(native && typeof native\.redeemCode === "function"\) \|\| hasFullAccess\(\);/);
});

/* ================= Audit of #49: Apple's code window stays protected until it is closed ================= */
/* A player on puzzle 31 in Hard Mode, with stars, a bought fox and hints, opens the unlock screen at a locked level. */
function redeemer(extra={}){
  const store=codeStore(),prefs=preferences();
  const local=webStorage({"ftw-save":saveText(30,14,Object.assign({hard:true,stars:{0:3,1:2},owned:{wolf:true,fox:true},hints:2},extra))});
  const g=game({local,prefs,store});
  return{store,prefs,local,g};
}
const snapshot=g=>{const s=g.get();return{owned:JSON.stringify(s.owned),stars:s.stars,hints:s.hints,bonus:JSON.stringify(s.bonusResults)};};
test("While Apple's code window is open nothing can change saved progress, even after Apple's call has returned",async()=>{
  const {store,prefs,local,g}=redeemer();
  await g.bootGame({});await settle();
  await g.redeemOfferCode();await settle();
  const checkpoint=local.getItem("ftw-save");
  assert.equal(prefs.data.get("ftw-save"),checkpoint,"the checkpoint is in native storage");
  assert.equal(g.storeLocked(),true);assert.equal(g.get().redeeming,true);
  g.set({li:2,owned:{wolf:true}});assert.equal(g.save(),null,"a save attempt waits");
  g.finishBonusStage(BONUS.at(50),true);                   // a mini-game timer firing behind the window
  store.emit({productId:FULL,seq:30,verified:true,entitled:false,gemPacks:{},prices:{}});   // an update with nothing new
  store.emit(ENTITLED(31));                                // nor does one that grants the game: it may be an ordinary status report
  store.emit({productId:FULL,seq:32,verified:true,entitled:false,gemPacks:{ftw_gems_400:1},prices:{}});
  await tick(40);
  assert.equal(g.storeLocked(),true,"no store report lifts the lock");assert.equal(g.get().fullGame,false);
  assert.equal(local.getItem("ftw-save"),checkpoint);assert.equal(prefs.data.get("ftw-save"),checkpoint);
  assert.equal(g.get().bonusResults[50],undefined);
});
test("Code accepted: the lock lifts, the full game is applied once, and progress, items and stage stay as they were",async()=>{
  const {store,local,g}=redeemer();
  await g.bootGame({});await settle();
  const before=snapshot(g);
  assert.deepEqual([g.get().li,g.get().hardOn,g.get().fullGame],[4,false,false],"demo view while the code is unverified");
  await g.redeemOfferCode();await settle();
  store.emit(ENTITLED(40));store.emit(ENTITLED(41));store.emit(ENTITLED(42));   // RevenueCat may report more than once
  store.pending.find(p=>p.kind==="status").resolve(ENTITLED(5));                // and the launch check answers too
  await settle();
  assert.equal(g.storeLocked(),true);assert.equal(g.get().fullGame,false,"nothing applied while the window may be open");
  g.redeemWindowClosed();await settle();
  assert.equal(g.storeLocked(),false);assert.equal(g.get().fullGame,true);
  assert.equal(g.events.filter(e=>e[0]==="show"&&e[1]==="game").length,1,"applied exactly once");
  assert.deepEqual([g.get().li,g.get().hardOn],[30,true],"back to the saved level in Hard Mode");
  assert.deepEqual(snapshot(g),before,"items, stars, hints and mini-game results untouched");
  const saved=JSON.parse(local.getItem("ftw-save"));
  assert.deepEqual([saved.li,saved.hard,saved.owned.fox],[30,true,true]);
  // Later reports of the same code change nothing at all: no new save is even written.
  const revNow=rev(local.getItem("ftw-save"));
  store.emit(ENTITLED(43));store.emit(ENTITLED(44));await settle();
  assert.equal(rev(local.getItem("ftw-save")),revNow);
  assert.equal(g.events.filter(e=>e[0]==="toast"&&/chick/.test(e[1])).length<=1,true);
});
test("Code window cancelled or closed: Back to the game lifts the lock, asks the store once more, changes nothing",async()=>{
  const {store,local,g}=redeemer();
  await g.bootGame({});await settle();
  store.pending.splice(0).forEach(p=>p.resolve({productId:FULL,seq:1,verified:true,entitled:false,gemPacks:{},prices:{}}));await settle();
  const saved=local.getItem("ftw-save"),before=snapshot(g);
  await g.redeemOfferCode();await settle();
  const statusCalls=store.calls.filter(c=>c==="status").length;
  g.redeemWindowClosed();await settle();
  assert.equal(g.storeLocked(),false);assert.equal(g.get().storeBusy,false);assert.equal(g.els["store-lock-done"].hidden,true);
  assert.equal(store.calls.filter(c=>c==="status").length,statusCalls+1,"the store is asked once more");
  assert.match(g.els["unlock-status"].textContent,/If your code worked/);
  assert.equal(g.get().fullGame,false);assert.deepEqual(snapshot(g),before);
  assert.equal(JSON.parse(local.getItem("ftw-save")).li,30);
  // A code that did work but was reported late is still applied, once, after the window has closed.
  store.pending.find(p=>p.kind==="status").resolve(ENTITLED(60));await settle();
  assert.equal(g.get().fullGame,true);assert.equal(g.get().li,30);
  g.redeemWindowClosed();assert.equal(g.storeLocked(),false,"a second tap does nothing");
  void saved;
});
test("Apple's window fails to open: the lock lifts at once and nothing changes",async()=>{
  const {store,local,g}=redeemer();
  store.redeemAnswer=()=>Promise.reject(new Error("StoreKit unavailable"));
  await g.bootGame({});await settle();
  const before=snapshot(g);
  await within(g.redeemOfferCode());
  assert.equal(g.storeLocked(),false);assert.equal(g.get().storeBusy,false);assert.equal(g.get().redeeming,false);
  assert.match(g.els["unlock-status"].textContent,/can't be redeemed here/);
  assert.deepEqual(snapshot(g),before);assert.equal(JSON.parse(local.getItem("ftw-save")).li,30);
});
test("A report before Apple's call returns changes nothing; Back appears only once the call has returned",async()=>{
  const {store,g}=redeemer();
  let openWindow;store.redeemAnswer=()=>new Promise(r=>{openWindow=r;});
  await g.bootGame({});await settle();
  const redeeming=g.redeemOfferCode();await settle();
  store.emit(ENTITLED(70));await settle();
  assert.equal(g.storeLocked(),true);assert.equal(g.get().fullGame,false);
  assert.ok(!(g.els["store-lock-done"]&&g.els["store-lock-done"].hidden===false),"no Back button before Apple's call has returned");
  g.redeemWindowClosed();await settle();
  assert.equal(g.storeLocked(),true,"Back cannot be used before Apple's call has returned");
  openWindow({seq:71});await redeeming;
  assert.equal(g.els["store-lock-done"].hidden,false);
  g.redeemWindowClosed();await settle();
  assert.equal(g.storeLocked(),false);assert.equal(g.get().fullGame,true);assert.equal(g.get().li,30);
});
test("iOS restarts the game behind Apple's window: the checkpoint loads and the code is applied without losing progress",async()=>{
  const {store,prefs,local,g}=redeemer({gemUnlocked:{fox:15}});
  await g.bootGame({});await settle();
  await g.redeemOfferCode();await settle();
  const checkpoint=prefs.data.get("ftw-save");
  // The web view comes back with an older copy of its own storage (what 1.0.0 lost), and a fresh page.
  local.setItem("ftw-save",saveText(1,3));local.setItem("ftw-save-backup-v1",saveText(1,3));
  const store2=codeStore(),after=game({local,prefs,store:store2});
  await after.bootGame({});await settle();
  assert.equal(JSON.parse(local.getItem("ftw-save")).li,30,"the checkpoint is the newest copy and is restored");
  assert.ok(rev(local.getItem("ftw-save"))>=rev(checkpoint));
  assert.equal(after.storeLocked(),false,"a fresh page has no lock");
  store2.emit(ENTITLED(1));await settle();                 // the new page's listener hears about the code
  assert.equal(after.get().fullGame,true);assert.deepEqual([after.get().li,after.get().hardOn],[30,true]);
  assert.equal(after.get().owned.fox,true);
  assert.equal(JSON.parse(local.getItem("ftw-save")).gemUnlocked.fox,15,"gem spending record kept");
  void g;
});
test("The lock card's Back to the game button gets through the input blocker",()=>{
  const block=between('for (const type of ["pointerdown"','$("store-lock-reload").addEventListener');
  const listeners=[];
  vm.runInNewContext(block,{window:{addEventListener:(type,fn)=>listeners.push({type,fn})},storeLocked:()=>true});
  const fire=sel=>{const e={target:{closest:s=>s===sel?{}:null},stopped:0,stopImmediatePropagation(){this.stopped++;},preventDefault(){}};
    for(const l of listeners)if(l.type==="click")l.fn(e);return e;};
  assert.equal(fire("#store-lock-done").stopped,0);assert.equal(fire("#store-lock-reload").stopped,0);
  assert.equal(fire("#unlock-buy").stopped,1);
  assert.match(html,/\$\("store-lock-done"\)\.addEventListener\("click",redeemWindowClosed\);/);
});

test("Race from the audit, with the real serialized bridge: a status check ahead of Apple's window cannot unlock early",async()=>{
  // An owner launches; the launch status check is still running (demo view) when they tap Have a code. That check then
  // answers with the existing entitlement, and RevenueCat reports it to the change listener as well.
  const listeners=[],opened=[];let answerStatus;
  const info={entitlements:{active:{full_game:{isActive:true}}},nonSubscriptionTransactions:[]};
  let g,local,prefs;
  const plugin={
    configure:async()=>{},getProducts:async()=>({products:[]}),
    getCustomerInfo:()=>new Promise(r=>{answerStatus=()=>{listeners.forEach(cb=>cb(info));r({customerInfo:info});};}),
    addCustomerInfoUpdateListener:async cb=>{listeners.push(cb);return"id";},
    presentCodeRedemptionSheet:async()=>{opened.push({locked:g.storeLocked(),web:local.getItem("ftw-save"),native:prefs.data.get("ftw-save")});}
  };
  const w=loadBridge(),bridge=w.FTWStoreBridge.create(plugin,"appl_examplekey",w.FTWCatalog,"ios");
  prefs=preferences();local=webStorage({"ftw-save":saveText(30,10,{hard:true,owned:{wolf:true,fox:true}})});
  g=game({local,prefs,store:bridge});
  await g.bootGame({});await settle();
  assert.equal(typeof answerStatus,"function","the launch status check is running");
  assert.equal(g.get().li,4);
  const redeeming=g.redeemOfferCode();await settle();
  const checkpoint=prefs.data.get("ftw-save");
  assert.equal(g.storeLocked(),true);assert.equal(opened.length,0,"Apple's window waits behind the status check");
  answerStatus();await settle();                           // status answers; the listener hears the existing entitlement
  g.set({li:2});assert.equal(g.save(),null,"progress cannot move on after the checkpoint");
  await redeeming;await settle();
  assert.equal(opened.length,1,"Apple's window opened");
  assert.equal(opened[0].locked,true,"and the game was still locked when it did");
  assert.equal(opened[0].native,checkpoint,"with the checkpoint still the newest save in native storage");
  assert.equal(opened[0].web,checkpoint);
  assert.equal(g.get().fullGame,false,"store answers wait until the player is back");
  g.redeemWindowClosed();await settle();
  assert.equal(g.storeLocked(),false);assert.equal(g.get().fullGame,true);
  assert.deepEqual([g.get().li,g.get().hardOn,g.get().owned.fox],[30,true,true],"back to the saved level, Hard Mode and items");
});
