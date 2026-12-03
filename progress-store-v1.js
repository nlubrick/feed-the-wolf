/* Local progress recovery for the web beta and native shell.
   A save can live in up to four places: the web view's own copy ("ftw-save"), a second web-view copy, an IndexedDB copy,
   and, in the app, a native copy (store-bridge-v1.js). Every save carries a revision number ("rev") that goes up by one
   with each save and is never reset, so on launch the copy with the highest revision is the newest, whatever the clock says.
   Saves from 1.0.0 have no revision; they count as revision 0, and on a tie the web view's own copy wins, as it did in 1.0.0.
   The same-origin browser stores are independent of Test/real-money entitlements.
   A downloaded JSON backup is required for recovery after ALL site data is deleted. */
(function(root){
"use strict";
const KEY="ftw-save", FALLBACK="ftw-save-backup-v1", DB_NAME="ftw-progress-backup-v1", STORE="snapshots", SLOT="latest", LIMIT=2000000;
let dbReady=null, pending=Promise.resolve(), damaged=false;
function parse(text){
 if(typeof text!=="string"||text.length<2||text.length>LIMIT)return null;
 try{
  const s=JSON.parse(text);
  if(!s||typeof s!=="object"||Array.isArray(s))return null;
  if(!s.cleared||typeof s.cleared!=="object"||Array.isArray(s.cleared))return null;
  if(!Number.isInteger(s.li)||s.li<0||s.li>100)return null;
  return s;
 }catch(e){return null;}
}
function readLocal(key){try{return root.localStorage.getItem(key);}catch(e){return null;}}
function writeLocal(key,text){try{root.localStorage.setItem(key,text);return true;}catch(e){return false;}}
function openDB(){
 if(dbReady)return dbReady;
 dbReady=new Promise(resolve=>{
  if(!root.indexedDB){resolve(null);return;}
  try{
   const req=root.indexedDB.open(DB_NAME,1);
   req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains(STORE))req.result.createObjectStore(STORE);};
   req.onsuccess=()=>resolve(req.result);
   req.onerror=()=>resolve(null);req.onblocked=()=>resolve(null);
  }catch(e){resolve(null);}
 });
 return dbReady;
}
async function readDB(){
 const db=await openDB();if(!db)return null;
 return new Promise(resolve=>{
  try{const tx=db.transaction(STORE,"readonly"),r=tx.objectStore(STORE).get(SLOT);
   r.onsuccess=()=>resolve(r.result||null);r.onerror=()=>resolve(null);
   tx.onabort=()=>resolve(null);
  }catch(e){resolve(null);}
 });
}
async function writeDB(text){
 const db=await openDB();if(!db)return false;
 return new Promise(resolve=>{
  try{
   const tx=db.transaction(STORE,"readwrite");
   tx.objectStore(STORE).put(text,SLOT);
   tx.oncomplete=()=>resolve(true);
   tx.onerror=()=>resolve(false);tx.onabort=()=>resolve(false);
  }catch(e){resolve(false);}
 });
}
async function deleteDB(){
 const db=await openDB();if(!db)return;
 await new Promise(resolve=>{
  try{
   const tx=db.transaction(STORE,"readwrite");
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
function revOf(s){return s&&Number.isSafeInteger(s.rev)&&s.rev>0?s.rev:0;}
/* Reads all four copies, keeps the valid ones, and picks the highest revision (ties: primary, native, local backup,
   browser backup). Only then does it repair the other copies and hand the winner to the game to load. Nothing is written
   while the copies are being compared. */
async function recover(native){
 const primary=readLocal(KEY),found=[];
 const consider=(source,text)=>{const s=parse(text);if(s)found.push({source,text,rev:revOf(s)});};
 consider("primary",primary);
 let nativeText=null;
 if(native&&typeof native.read==="function"){try{nativeText=await native.read();}catch(e){nativeText=null;}consider("native",nativeText);}
 const fallbackText=readLocal(FALLBACK);consider("local-backup",fallbackText);
 const dbText=await readDB();consider("browser-backup",dbText);
 if(!found.length){
  if(primary!==null&&primary!==""){damaged=true;return {source:"damaged",recovered:false,warning:true,rev:0,text:null};}
  return {source:"new",recovered:false,rev:0,text:null};
 }
 let best=found[0];for(const c of found)if(c.rev>best.rev)best=c;
 const top=found.reduce((m,c)=>Math.max(m,c.rev),0);
 // Repair: every copy that is missing, damaged or older now gets the winner.
 if(primary!==best.text&&!writeLocal(KEY,best.text))console.warn("Feed the Wolf: could not repair the primary save");
 if(fallbackText!==best.text||dbText!==best.text)put(best.text);
 if(native&&typeof native.put==="function"&&nativeText!==best.text){try{native.put(best.text);}catch(e){}}
 return {source:best.source,recovered:best.source!=="primary",rev:top,text:best.text};
}
function blocked(){return damaged;}
function clear(){
 damaged=false;
 try{root.localStorage.removeItem(FALLBACK);}catch(e){}
 pending=pending.then(()=>deleteDB()).catch(()=>{});
 return pending;
}
async function replace(text){
 const s=parse(text);
 if(!s)throw Error("That is not a valid Feed the Wolf save.");
 // An imported save must outrank every copy already here, or the next launch would pick an older copy over it.
 s.rev=Math.max(revOf(s),revOf(parse(readLocal(KEY))),revOf(parse(readLocal(FALLBACK))))+1;text=JSON.stringify(s);
 if(!writeLocal(KEY,text))throw Error("The browser could not save this file. Check private browsing or site storage settings.");
 damaged=false;put(text);await pending;
 if(root.FTWNativeSave)await root.FTWNativeSave.put(text);
}
function current(){
 return parse(readLocal(KEY))||parse(readLocal(FALLBACK));
}
root.FTWProgress=Object.freeze({parse,revOf,put,recover,blocked,clear,replace,current});
})(typeof window!=="undefined"?window:globalThis);
