/* Feed the Wolf: the bridge between the game and the real stores, through RevenueCat (Apple App Store and Google Play).
   It only switches on inside the iPhone or Android app, and only when this build was given a store key.
   The game never trusts anything but what this returns: {verified:true, entitled:true} comes only from the store's own records.
   Also keeps a second copy of the save in the phone's app storage, so an update or a storage clean-up cannot lose progress. */
(function(root){
"use strict";
const SAVE_KEY="ftw-save";
function create(plugin,key,catalog){
 const packs=catalog.PRODUCTS.filter(p=>p.gems>0).map(p=>p.id),ids=catalog.PRODUCTS.map(p=>p.id);
 let ready=null,products=null;
 const init=()=>ready||(ready=Promise.resolve(plugin.configure({apiKey:key})).catch(e=>{ready=null;throw e;}));
 async function loadProducts(){
  if(!products){const r=await plugin.getProducts({productIdentifiers:ids,type:"NON_SUBSCRIPTION"});products=(r&&r.products)||[];}
  return products;
 }
 /* What the store says this customer owns: the full-game entitlement, and how many of each gem pack they have ever bought. */
 function summary(info,productId){
  const active=info&&info.entitlements&&info.entitlements.active,ent=active&&active[catalog.ENTITLEMENT];
  const gemPacks={},seen=new Set();
  for(const t of (info&&info.nonSubscriptionTransactions)||[]){
   if(!t||!packs.includes(t.productIdentifier)||seen.has(t.transactionIdentifier))continue;
   seen.add(t.transactionIdentifier);gemPacks[t.productIdentifier]=(gemPacks[t.productIdentifier]||0)+1;
  }
  const prices={};for(const p of products||[])if(p&&ids.includes(p.identifier)&&typeof p.priceString==="string")prices[p.identifier]=p.priceString;
  return{productId,verified:!!info,entitled:!!(info&&ent&&ent.isActive!==false),gemPacks,prices,displayPrice:prices[catalog.FULL_ID]};
 }
 return{
  async status(productId){await init();const r=await plugin.getCustomerInfo();try{await loadProducts();}catch(e){}return summary(r&&r.customerInfo,productId);},
  async purchase(productId){
   await init();const product=(await loadProducts()).find(p=>p.identifier===productId);
   if(!product)throw new Error("That product is not available in this store yet.");
   try{const r=await plugin.purchaseStoreProduct({product});return summary(r&&r.customerInfo,productId);}
   catch(e){if(e&&e.userCancelled)return{productId,verified:false,entitled:false,cancelled:true};throw e;}
  },
  async restore(productId){await init();const r=await plugin.restorePurchases();try{await loadProducts();}catch(e){}return summary(r&&r.customerInfo,productId);}
 };
}
/* A second copy of the save in native app storage. Puts it back if the web view's own copy has gone missing,
   or if the native copy is newer. iOS can restart the web view behind an Apple purchase or restore sheet before
   its own storage reaches disk; the native copy survives that, so the newest save (by its "at" stamp) wins. */
function stampOf(text){try{const s=JSON.parse(text);return s&&Number.isFinite(s.at)?s.at:null;}catch(e){return null;}}
function backup(prefs,storage,reload){
 let last=Promise.resolve();
 const put=text=>{
  try{const p=Promise.resolve(prefs.set({key:SAVE_KEY,value:String(text)})).catch(()=>{});last=last.then(()=>p);}catch(e){}
  return last;
 };
 /* Resolves once every native write so far has landed. Call before opening a store sheet. */
 const flush=()=>last.then(()=>true,()=>false);
 const restore=async()=>{
  try{
   const local=storage.getItem(SAVE_KEY);
   const r=await prefs.get({key:SAVE_KEY});
   if(!r||typeof r.value!=="string"||r.value.length<2)return false;
   JSON.parse(r.value);
   if(local){
    const nativeAt=stampOf(r.value),localAt=stampOf(local);
    if(nativeAt===null||(localAt!==null&&localAt>=nativeAt))return false;   // never replace a save that is as new or newer
   }
   storage.setItem(SAVE_KEY,r.value);if(reload)reload();return true;
  }catch(e){return false;}
 };
 return{put,flush,restore};
}
root.FTWStoreBridge=Object.freeze({create,backup});
const cap=root.Capacitor,plugins=cap&&cap.Plugins,platform=cap&&typeof cap.getPlatform==="function"?cap.getPlatform():"web";
const cfg=root.FTW_STORE_CONFIG||{},key=cfg.revenueCat&&cfg.revenueCat[platform];
if((platform==="ios"||platform==="android")&&plugins){
 if(plugins.Purchases&&typeof key==="string"&&key.length>8&&root.FTWCatalog)root.FeedTheWolfStore=create(plugins.Purchases,key,root.FTWCatalog);
 if(plugins.Preferences){
  let storage=null;try{storage=root.localStorage;}catch(e){}
  if(storage){
   /* The game awaits `ready` before it reads its save, so a newer native copy is in place without a reload.
      Only if the game had already started (it should not) does a one-time reload pick it up. */
   const b=backup(plugins.Preferences,storage,()=>{try{if(root.__ftwBooted&&!root.sessionStorage.getItem("ftw-restored")){root.sessionStorage.setItem("ftw-restored","1");root.location.reload();}}catch(e){}});
   root.FTWNativeSave=b;b.ready=b.restore();
  }
 }
}
})(typeof window!=="undefined"?window:globalThis);
