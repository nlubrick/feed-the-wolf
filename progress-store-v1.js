/* Local progress recovery for the web beta and native shell.
   A save can live in up to four places: the web view's own copy ("ftw-save"), a second web-view copy, an IndexedDB copy,
   and, in the app, a native copy (store-bridge-v1.js). Every save carries a revision number ("rev") that goes up by one
   with each save and is never reset, so on launch the copy with the highest revision is the newest, whatever the clock says.
   Saves from 1.0.0 have no revision; they count as revision 0, and on a tie the web view's own copy wins, as it did in 1.0.0.

   Each copy is read as one of: "ok" (here is its text), "missing" (there is definitely no copy) or "error" (it could not be
   read, or did not answer in time). An error is never treated as missing. If any copy could not be read, recovery does not
   repair or overwrite anything, the game saves nothing (blocked), and the game retries until every copy can be compared.

   The same-origin browser stores are independent of Test/real-money entitlements.
   A downloaded JSON backup is required for recovery after ALL site data is deleted. */
(function(root){
"use strict";
const KEY="ftw-save", FALLBACK="ftw-save-backup-v1", DB_NAME="ftw-progress-backup-v1", STORE="snapshots", SLOT="latest", LIMIT=2000000;
/* Set once this device has written or read an IndexedDB copy. Until then, an IndexedDB that cannot even be opened cannot
   be holding one of our saves (it never accepted one), so it counts as missing rather than blocking every save forever on a
   browser without working IndexedDB. Once marked, any IndexedDB failure counts as a failed read. */
const DB_MARK="ftw-save-idb-v1";
const READ_TIMEOUT=2500, OPEN_TIMEOUT=3000, ATTEMPTS=3, RETRY_DELAY=300;
let dbReady=null, pending=Promise.resolve(), damaged=false, uncertain=false;
const later=(f,ms)=>typeof setTimeout==="function"?setTimeout(f,ms):null;
const cancel=h=>{if(h!==null&&typeof clearTimeout==="function")clearTimeout(h);};
const wait=ms=>new Promise(r=>{if(later(r,ms)===null)r();});
const plain=v=>!!v&&typeof v==="object"&&!Array.isArray(v);
/* A valid save, or null. Saves with a revision (1.0.1 on) are written whole by the game, so every field must be there and
   the right type. Saves without one (1.0.0 and earlier) keep the older, looser check so they still load. */
function parse(text){
 if(typeof text!=="string"||text.length<2||text.length>LIMIT)return null;
 let s;try{s=JSON.parse(text);}catch(e){return null;}
 if(!plain(s)||!plain(s.cleared))return null;
 if(!Number.isInteger(s.li)||s.li<0||s.li>100)return null;
 if(!Object.prototype.hasOwnProperty.call(s,"rev"))return s;
 if(!Number.isSafeInteger(s.rev)||s.rev<1||s.sv!==2||s.li>99)return null;
 for(const k of ["stars","owned","worn","gemUnlocked","bs","hp","dd","seen"])if(!plain(s[k]))return null;
 if(!Number.isInteger(s.cs)||s.cs<1||s.cs>1000||typeof s.hard!=="boolean")return null;
 if(!Number.isFinite(s.hints)||s.hints<0||!Number.isFinite(s.lg)||s.lg<0)return null;
 return s;
}
function revOf(s){return s&&Number.isSafeInteger(s.rev)&&s.rev>0?s.rev:0;}
function readLocal(key){try{return root.localStorage.getItem(key);}catch(e){return null;}}
function writeLocal(key,text){try{root.localStorage.setItem(key,text);return true;}catch(e){return false;}}
function readLocalCopy(key){
 try{const v=root.localStorage.getItem(key);return v===null||v===undefined?{status:"missing"}:{status:"ok",text:String(v)};}
 catch(e){return{status:"error",reason:"storage unavailable"};}
}
function markDB(){try{root.localStorage.setItem(DB_MARK,"1");}catch(e){}}
function dbMarked(){try{return root.localStorage.getItem(DB_MARK)==="1";}catch(e){return true;}}
/* Resolves {status:"ok",db}, {status:"missing"} (no IndexedDB here) or {status:"error"}. A failed open is retried next time. */
function openDB(){
 if(dbReady)return dbReady;
 dbReady=new Promise(resolve=>{
  if(!root.indexedDB){resolve({status:"missing"});return;}
  let done=false,timer=null;const finish=r=>{if(!done){done=true;cancel(timer);resolve(r);}};
  timer=later(()=>finish({status:"error",reason:"timeout"}),OPEN_TIMEOUT);
  try{
   const req=root.indexedDB.open(DB_NAME,1);
   req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains(STORE))req.result.createObjectStore(STORE);};
   req.onsuccess=()=>{const db=req.result;if(done){try{db.close();}catch(e){}return;}
    db.onversionchange=()=>{try{db.close();}catch(e){}dbReady=null;};db.onclose=()=>{dbReady=null;};finish({status:"ok",db});};
   req.onerror=()=>finish({status:"error",reason:"open"});
   req.onblocked=()=>finish({status:"error",reason:"blocked"});
  }catch(e){finish({status:"error",reason:"open"});}
 }).then(r=>{if(r.status!=="ok")dbReady=null;return r;});
 return dbReady;
}
async function readDB(){
 const o=await openDB();
 if(o.status==="missing")return{status:"missing"};
 if(o.status!=="ok")return dbMarked()?{status:"error",reason:o.reason}:{status:"missing"};
 return new Promise(resolve=>{
  try{
   const tx=o.db.transaction(STORE,"readonly"),r=tx.objectStore(STORE).get(SLOT);
   r.onsuccess=()=>{const v=r.result;if(v===undefined||v===null)resolve({status:"missing"});else{markDB();resolve({status:"ok",text:typeof v==="string"?v:""});}};
   r.onerror=()=>resolve({status:"error",reason:"read"});
   tx.onabort=()=>resolve({status:"error",reason:"read"});
  }catch(e){dbReady=null;resolve({status:"error",reason:"read"});}
 });
}
async function writeDB(text){
 const o=await openDB();if(o.status!=="ok")return false;
 return new Promise(resolve=>{
  try{
   const tx=o.db.transaction(STORE,"readwrite");
   tx.objectStore(STORE).put(text,SLOT);
   tx.oncomplete=()=>{markDB();resolve(true);};
   tx.onerror=()=>resolve(false);tx.onabort=()=>resolve(false);
  }catch(e){dbReady=null;resolve(false);}
 });
}
async function deleteDB(){
 const o=await openDB();if(o.status!=="ok")return;
 await new Promise(resolve=>{
  try{
   const tx=o.db.transaction(STORE,"readwrite");
   tx.objectStore(STORE).delete(SLOT);
   tx.oncomplete=()=>resolve();tx.onerror=()=>resolve();tx.onabort=()=>resolve();
  }catch(e){resolve();}
 });
}
function put(text){
 if(!parse(text))return false;
 const local=writeLocal(FALLBACK,text);
 pending=pending.then(()=>writeDB(text)).catch(()=>false);
 return local;
}
/* A read that has not answered within `ms` counts as failed, never as missing. */
function withTimeout(promise,ms){
 return new Promise(resolve=>{
  let done=false,timer=null;const finish=r=>{if(!done){done=true;cancel(timer);resolve(r);}};
  timer=later(()=>finish({status:"error",reason:"timeout"}),ms);
  Promise.resolve(promise).then(finish,e=>finish({status:"error",reason:String(e&&e.message||e)}));
 });
}
function nativeCopy(r){
 if(r&&typeof r==="object"&&(r.status==="ok"||r.status==="missing"||r.status==="error"))return r.status==="ok"&&typeof r.text!=="string"?{status:"error",reason:"bad answer"}:r;
 return{status:"error",reason:"bad answer"};
}
async function readAll(native,timeout){
 const hasNative=!!native&&typeof native.read==="function";
 const [nat,db]=await Promise.all([
  hasNative?withTimeout(Promise.resolve().then(()=>native.read()).then(nativeCopy),timeout):{status:"absent"},
  withTimeout(readDB(),timeout)
 ]);
 return{"primary":readLocalCopy(KEY),"native":nat,"local-backup":readLocalCopy(FALLBACK),"browser-backup":db};
}
/* Reads all four copies (retrying copies that fail), validates them and picks the highest revision (ties: primary, native,
   local backup, browser backup). Only when every copy has been read does it repair the others and hand the winner to the
   game. If a copy still cannot be read, nothing is written, saving stays blocked, and the result says `uncertain`. */
async function recover(native,opts){
 const o=opts||{},attempts=o.attempts||ATTEMPTS,timeout=o.timeout||READ_TIMEOUT,delay=o.retryDelay==null?RETRY_DELAY:o.retryDelay;
 let reads=null;
 for(let a=0;a<attempts;a++){
  if(a)await wait(delay*a);
  reads=await readAll(native,timeout);
  if(!Object.values(reads).some(r=>r.status==="error"))break;
 }
 const found=[],failed=[];
 for(const [source,r] of Object.entries(reads)){
  if(r.status==="error"){failed.push(source);continue;}
  const s=r.status==="ok"?parse(r.text):null;
  if(s)found.push({source,text:r.text,rev:revOf(s)});
 }
 let best=null;for(const c of found)if(!best||c.rev>best.rev)best=c;
 const top=found.reduce((m,c)=>Math.max(m,c.rev),0);
 if(failed.length){
  uncertain=true;
  return{source:best?best.source:"none",recovered:false,uncertain:true,failed,rev:top,text:best?best.text:null};
 }
 const primary=reads.primary;
 if(!best){
  if(primary.status==="ok"&&primary.text!==""){damaged=true;return{source:"damaged",recovered:false,warning:true,rev:0,text:null};}
  return{source:"new",recovered:false,rev:0,text:null};
 }
 // Every copy was read. Repair the ones that are missing, damaged or older with the winner.
 const textOf=r=>r.status==="ok"?r.text:null;
 if(textOf(primary)!==best.text&&!writeLocal(KEY,best.text)&&typeof console!=="undefined")console.warn("Feed the Wolf: could not repair the primary save");
 if(textOf(reads["local-backup"])!==best.text||textOf(reads["browser-backup"])!==best.text)put(best.text);
 if(reads.native.status!=="absent"&&textOf(reads.native)!==best.text){try{native.put(best.text);}catch(e){}}
 return{source:best.source,recovered:best.source!=="primary",rev:top,text:best.text};
}
/* Saving is blocked while the save is unreadable (damaged) or a copy could not be read (uncertain). */
function blocked(){return damaged||uncertain;}
/* The game calls this once a later recovery has read every copy and the newest is the one it already loaded. */
function resume(){uncertain=false;}
function clear(){
 damaged=false;
 try{root.localStorage.removeItem(FALLBACK);}catch(e){}
 pending=pending.then(()=>deleteDB()).catch(()=>{});
 return pending;
}
async function replace(text){
 const s=parse(text);
 if(!s)throw Error("That is not a valid Feed the Wolf save.");
 // An imported save must outrank every copy here, so all four are read first; if one cannot be read, nothing is written.
 const native=root.FTWNativeSave,reads=await readAll(native,READ_TIMEOUT);
 if(Object.values(reads).some(r=>r.status==="error"))throw Error("Saved progress could not be checked just now. Please try again.");
 let top=revOf(s);
 for(const r of Object.values(reads))if(r.status==="ok")top=Math.max(top,revOf(parse(r.text)));
 const copy=Object.assign({},s,{rev:top+1,sv:2});
 for(const k of ["stars","owned","worn","gemUnlocked","bs","hp","dd","seen"])if(!plain(copy[k]))copy[k]={};
 if(!Number.isInteger(copy.cs)||copy.cs<1)copy.cs=1;
 copy.hard=copy.hard===true;copy.li=Math.min(copy.li,99);
 if(!Number.isFinite(copy.hints)||copy.hints<0)copy.hints=0;
 if(!Number.isFinite(copy.lg)||copy.lg<0)copy.lg=0;
 text=JSON.stringify(copy);
 if(!parse(text))throw Error("That is not a valid Feed the Wolf save.");
 if(!writeLocal(KEY,text))throw Error("The browser could not save this file. Check private browsing or site storage settings.");
 damaged=false;uncertain=false;put(text);await pending;
 if(native&&typeof native.put==="function")await native.put(text);
}
function current(){
 return parse(readLocal(KEY))||parse(readLocal(FALLBACK));
}
root.FTWProgress=Object.freeze({parse,revOf,put,recover,blocked,resume,clear,replace,current});
})(typeof window!=="undefined"?window:globalThis);
