/* Feed the Wolf: the bridge between the game and the real stores, through RevenueCat (Apple App Store and Google Play).
   It only switches on inside the iPhone or Android app, and only when this build was given a store key.
   The game never trusts anything but what this returns: {verified:true, entitled:true} comes only from the store's own records.
   Also keeps a copy of the save in the phone's native app storage (see backup below). */
(function(root){
"use strict";
const SAVE_KEY="ftw-save";
function create(plugin,key,catalog,platform){
 const packs=catalog.PRODUCTS.filter(p=>p.gems>0).map(p=>p.id),ids=catalog.PRODUCTS.map(p=>p.id);
 let ready=null,products=null,tail=Promise.resolve(),seq=0;
 const init=()=>ready||(ready=Promise.resolve(plugin.configure({apiKey:key})).catch(e=>{ready=null;throw e;}));
 async function loadProducts(){
  if(!products){const r=await plugin.getProducts({productIdentifiers:ids,type:"NON_SUBSCRIPTION"});products=(r&&r.products)||[];}
  return products;
 }
 /* One store call at a time, in the order they were asked for. Each answer carries `seq`, which only goes up, so the game
    can tell an older answer (say, a status check that was already on its way) from a newer one (the purchase that followed it). */
 function serial(task){
  const n=++seq,job=tail.then(()=>task(n));
  tail=job.then(()=>{},()=>{});
  return job;
 }
 /* What the store says this customer owns: the full-game entitlement, and how many of each gem pack they have ever bought. */
 function summary(info,productId,n){
  const active=info&&info.entitlements&&info.entitlements.active,ent=active&&active[catalog.ENTITLEMENT];
  const gemPacks={},seen=new Set();
  for(const t of (info&&info.nonSubscriptionTransactions)||[]){
   if(!t||!packs.includes(t.productIdentifier)||seen.has(t.transactionIdentifier))continue;
   seen.add(t.transactionIdentifier);gemPacks[t.productIdentifier]=(gemPacks[t.productIdentifier]||0)+1;
  }
  const prices={};for(const p of products||[])if(p&&ids.includes(p.identifier)&&typeof p.priceString==="string")prices[p.identifier]=p.priceString;
  return{productId,seq:n,verified:!!info,entitled:!!(info&&ent&&ent.isActive!==false),gemPacks,prices,displayPrice:prices[catalog.FULL_ID]};
 }
 return{
  status(productId){return serial(async n=>{await init();const r=await plugin.getCustomerInfo();try{await loadProducts();}catch(e){}return summary(r&&r.customerInfo,productId,n);});},
  purchase(productId){return serial(async n=>{
   await init();const product=(await loadProducts()).find(p=>p.identifier===productId);
   if(!product)throw new Error("That product is not available in this store yet.");
   try{const r=await plugin.purchaseStoreProduct({product});return summary(r&&r.customerInfo,productId,n);}
   catch(e){if(e&&e.userCancelled)return{productId,seq:n,verified:false,entitled:false,cancelled:true};throw e;}
  });},
  restore(productId){return serial(async n=>{await init();const r=await plugin.restorePurchases();try{await loadProducts();}catch(e){}return summary(r&&r.customerInfo,productId,n);});},
  /* iPhone only: Apple's own sheet for typing an offer code (free full game for friends and family, say). It returns as
     soon as the sheet is up; what the code unlocks arrives later through onChange. */
  redeemCode:platform==="ios"&&typeof plugin.presentCodeRedemptionSheet==="function"
   ?()=>serial(async n=>{await init();await plugin.presentCodeRedemptionSheet();return{seq:n};}):undefined,
  /* Calls back with the store's answer whenever RevenueCat learns something new about this customer outside a call made
     here: a code redeemed in Apple's sheet or the App Store app, an Ask to Buy approval.
     Resolves true once listening. */
  onChange(callback){
   if(typeof plugin.addCustomerInfoUpdateListener!=="function")return Promise.resolve(false);
   return init().then(()=>plugin.addCustomerInfoUpdateListener(info=>{
    let answer=null;try{answer=summary(info,catalog.FULL_ID,++seq);}catch(e){return;}
    try{callback(answer);}catch(e){}
   })).then(()=>true,()=>false);
  }
 };
}
/* A copy of the save in native app storage (Capacitor Preferences). iOS can restart the game's web view behind an Apple
   purchase or restore sheet before the web view's own storage reaches disk; the native copy survives that.
   Writes go one at a time: each one starts only after the one before it has finished, so an older save can never land
   on top of a newer one. On launch, progress-store-v1.js compares this copy with the other three by save revision. */
function backup(prefs){
 let tail=Promise.resolve(),latest=0,newest=Promise.resolve(true);
 const SKIPPED={};
 function serial(task){const job=tail.then(task);tail=job.then(()=>{},()=>{});return job;}
 /* Resolves true once this save (or a newer one queued behind it) is in native storage, false if that write failed. */
 function put(text){
  const value=String(text),n=++latest;
  const out=serial(async()=>{
   if(n!==latest)return SKIPPED;                    // a newer save is already queued; writing this one would be wasted
   await prefs.set({key:SAVE_KEY,value});return true;
  }).then(r=>r===SKIPPED?newest:r,()=>false);
  newest=out;return out;
 }
 /* Writes this exact save and reads it back. True only if native storage now holds it. Used before any store sheet opens. */
 function checkpoint(text){
  const value=String(text);++latest;
  const out=serial(async()=>{
   await prefs.set({key:SAVE_KEY,value});
   const r=await prefs.get({key:SAVE_KEY});
   return !!r&&r.value===value;
  }).then(ok=>ok===true,()=>false);
  newest=out;return out;
 }
 /* The native copy: {status:"ok",text}, {status:"missing"} (definitely no copy) or {status:"error"} (could not be read).
    A failed read is never reported as missing. Waits for writes already queued, but does not hold up later writes. */
 function read(){
  return tail.then(()=>prefs.get({key:SAVE_KEY})).then(r=>{
   // Preferences answers {value: string} or, for no copy, {value: null} (iOS, Android and web alike). Only that
   // explicit null means missing; an empty object, undefined or anything else is a failed read.
   if(!r||typeof r!=="object"||!Object.prototype.hasOwnProperty.call(r,"value"))return{status:"error",reason:"bad answer"};
   if(typeof r.value==="string")return{status:"ok",text:r.value};
   if(r.value===null)return{status:"missing"};
   return{status:"error",reason:"bad answer"};
  },e=>({status:"error",reason:String(e&&e.message||e)}));
 }
 return{put,checkpoint,read};
}
root.FTWStoreBridge=Object.freeze({create,backup});
const cap=root.Capacitor,plugins=cap&&cap.Plugins,platform=cap&&typeof cap.getPlatform==="function"?cap.getPlatform():"web";
const cfg=root.FTW_STORE_CONFIG||{},key=cfg.revenueCat&&cfg.revenueCat[platform];
if((platform==="ios"||platform==="android")&&plugins){
 if(plugins.Purchases&&typeof key==="string"&&key.length>8&&root.FTWCatalog)root.FeedTheWolfStore=create(plugins.Purchases,key,root.FTWCatalog,platform);
 if(plugins.Preferences)root.FTWNativeSave=backup(plugins.Preferences);
}
})(typeof window!=="undefined"?window:globalThis);
