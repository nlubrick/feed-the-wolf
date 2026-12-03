"use strict";
/* 1.0.1: progress was lost when an Apple purchase/restore sheet opened (iOS restarted the web view before its
   storage reached disk), and boards could stay small after the wolf's tip box went away. */
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const root=path.resolve(__dirname,"..");
const html=fs.readFileSync(path.join(root,"index.html"),"utf8");

function bridge(){
  const window={};
  vm.runInNewContext(fs.readFileSync(path.join(root,"store-bridge-v1.js"),"utf8"),{window});
  const native=new Map(),web=new Map(),writes=[];
  const prefs={
    set:({key,value})=>new Promise(r=>{writes.push(value);setTimeout(()=>{native.set(key,value);r();},5);}),
    get:async({key})=>({value:native.has(key)?native.get(key):null})
  };
  const storage={getItem:k=>web.has(k)?web.get(k):null,setItem:(k,v)=>web.set(k,String(v))};
  let reloads=0;
  const b=window.FTWStoreBridge.backup(prefs,storage,()=>reloads++);
  return {b,native,web,writes,reloads:()=>reloads};
}
const save=(li,at)=>JSON.stringify({cleared:{},li,sv:2,at});

test("A newer native save replaces an older web-view save (the purchase-sheet case)",async()=>{
  const {b,native,web}=bridge();
  native.set("ftw-save",save(7,2000));        // Level 8 reached the native copy before the sheet opened
  web.set("ftw-save",save(0,1000));           // the web view came back with an older copy
  assert.equal(await b.restore(),true);
  assert.equal(JSON.parse(web.get("ftw-save")).li,7);
});
test("An older or unstamped native save never replaces the web-view save",async()=>{
  const {b,native,web}=bridge();
  native.set("ftw-save",save(2,1000));web.set("ftw-save",save(7,2000));
  assert.equal(await b.restore(),false);assert.equal(JSON.parse(web.get("ftw-save")).li,7);
  native.set("ftw-save",JSON.stringify({cleared:{},li:2}));
  assert.equal(await b.restore(),false,"saves from 1.0.0 have no stamp and are left alone");
  native.set("ftw-save",save(9,2000));
  assert.equal(await b.restore(),false,"a tie keeps the web-view copy");
});
test("flush waits until the native copy has actually been written",async()=>{
  const {b,native}=bridge();
  b.put(save(3,1));b.put(save(4,2));
  assert.equal(native.has("ftw-save"),false);
  assert.equal(await b.flush(),true);
  assert.equal(JSON.parse(native.get("ftw-save")).li,4);
});
test("Every save is stamped, and the game saves to native storage before any store sheet opens",()=>{
  assert.match(html,/hard:hardOn, at:Date\.now\(\)\}\)/);
  const secure=html.slice(html.indexOf("async function secureSave(){"),html.indexOf("/* stay: the player chose to buy"));
  assert.match(secure,/save\(\);/);assert.match(secure,/FTWNativeSave\.flush\(\)/);
  const gem=html.slice(html.indexOf("async function buyGemPack(id){"),html.indexOf("$(\"st",html.indexOf("async function buyGemPack(id){")));
  assert.ok(gem.indexOf("await secureSave()")>0&&gem.indexOf("await secureSave()")<gem.indexOf("native.purchase(id)"),"gem purchase saves first");
  const act=html.slice(html.indexOf("async function storeAction(action){"),html.indexOf("$(\"unlock-buy\").addEventListener"));
  assert.ok(act.indexOf("await secureSave()")>0&&act.indexOf("await secureSave()")<act.indexOf("native[action]("),"full-game purchase and restore save first");
});
test("The game waits for the native save check before reading its save",()=>{
  const boot=html.slice(html.indexOf("async function bootGame(data){"),html.indexOf("if (hot && hot.ready)"));
  const ready=boot.indexOf("FTWNativeSave.ready"),start=boot.indexOf("start(data)");
  assert.ok(ready>0&&start>ready);
  assert.ok(boot.indexOf("__ftwBooted=true")<start);
});
test("The board re-fits when the space around it changes, not only when the window resizes",()=>{
  assert.match(html,/new ResizeObserver\(/);
  assert.match(html,/\.observe\(castle\.parentElement\)/);
});
