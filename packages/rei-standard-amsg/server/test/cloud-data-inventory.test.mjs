import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {createD1Adapter} from '../src/server/adapters/d1.js';
import {createTestD1} from './helpers/sqlite-d1.mjs';
import {encryptForStorage, decryptFromStorage, deriveUserEncryptionKey} from '../src/server/lib/encryption.js';
import {createCloudGuardedAdapter} from '../src/server/lib/cloud-data-guard.js';
import {writeClientStateEntries} from '../src/server/lib/client-state-store.js';
import * as inventory from '../src/server/lib/cloud-data-inventory.js';
const key='ab'.repeat(32);
async function fresh(){const raw=createTestD1();const db=createD1Adapter(raw);await db.initSchema();return {db,raw};}
const encrypt=(value)=>encryptForStorage(value,key);

test('inventory retains bad ciphertext and acked rows, merges chunks, exposes orphan chunks without secrets',async()=>{
 const {db}=await fresh();
 await db.upsertClientState('u',[
  {namespace:'char:a',key:'context',value:'\u001famsg-chunked\u001fv1\u001f2',updatedAt:1},
  {namespace:'\u001famsg-chunks\u001fchar:a',key:'context\u001f0',value:await encrypt('secret'),updatedAt:1},
  {namespace:'\u001famsg-chunks\u001fchar:a',key:'context\u001f1',value:await encrypt('body'),updatedAt:1},
  {namespace:'\u001famsg-chunks\u001fchar:b',key:'missing\u001f0',value:await encrypt('orphan'),updatedAt:1},
  {namespace:'bad',key:'bad',value:'invalid cipher',updatedAt:1}
 ]);
 await db.appendOutboxMessages('u',[{message_id:'acked',payload:await encrypt(JSON.stringify({content:'message secret'})),created_at:1}]);
 await db.ackOutboxMessages('u',['acked'],2);
 const result=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key,resolveOwner:({namespace})=>namespace?.startsWith('char:')?{owner:{type:'character',id:namespace.slice(5)},kind:'context'}:null});
 assert.equal(result.entries.length,4);
 assert.equal(result.entries.filter(e=>e.resource.type==='state').length,3);
 assert.equal(result.entries.find(e=>e.resource.owner?.id==='a').locator.rows.length,3);
 assert.equal(result.entries.find(e=>e.resource.type==='outbox').resource.status,'acked');
 assert.ok(result.entries.some(e=>e.resource.status==='unreadable'));
 assert.ok(result.entries.some(e=>e.resource.status==='orphan-chunks'));
 const publicJson=JSON.stringify(result.entries.map(e=>e.resource));
 assert.ok(!publicJson.includes('secret')); assert.ok(!publicJson.includes('invalid cipher')); assert.equal(result.complete,true);
});

test('inventory keeps explicit encrypted owner metadata and binds opaque resource IDs to users',async()=>{
 const {db}=await fresh();
 await db.upsertLlmCredentials('u',[{credId:'api',encryptedValue:await encrypt('{"apiKey":"TOPSECRET"}'),encryptedCloudMetadata:await encrypt(JSON.stringify({owner:{type:'character',id:'c',label:'Cherry'},kind:'chat-api'}))}]);
 await db.upsertLlmCredentials('other',[{credId:'api',encryptedValue:await encrypt('{}')}]);
 const a=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key});
 const b=await inventory.buildCloudDataInventory({db,userId:'other',userKey:key});
 assert.equal(a.entries[0].resource.owner.label,'Cherry');
 assert.equal(a.entries[0].resource.kind,'chat-api');
 assert.notEqual(a.entries[0].resource.id,b.entries[0].resource.id);
 assert.ok(!JSON.stringify(a.entries.map(e=>e.resource)).includes('TOPSECRET'));
});

test('inventory reports missing physical sources as gaps rather than empty successful inventory',async()=>{
 const {db,raw}=await fresh(); raw._raw.exec('DROP TABLE message_outbox');
 const result=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key});
 assert.equal(result.complete,false); assert.ok(result.gaps.some(g=>g.source==='outbox'));
});

test('cleanup refuses a preview whose encrypted ownership changed without row changes',async()=>{
 const {db}=await fresh();
 const entry={namespace:'n',key:'k',value:await encrypt('body'),updatedAt:1};
 await db.upsertClientState('u',[{...entry,encryptedCloudMetadata:await encrypt(JSON.stringify({owner:{type:'character',id:'first'}}))}]);
 const before=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key});
 await db.upsertClientState('u',[{...entry,encryptedCloudMetadata:await encrypt(JSON.stringify({owner:{type:'character',id:'second'}}))}]);
 assert.deepEqual(await db.deleteCloudResourceRows('u',[before.entries[0].locator]),{deleted:0,changed:1});
 assert.equal((await db.getClientState('u','n')).length,1);
});

test('cleanup refuses an orphan chunk preview when its root appears afterward',async()=>{
 const {db}=await fresh();
 await db.upsertClientState('u',[{namespace:'\u001famsg-chunks\u001fn',key:'k\u001f0',value:await encrypt('body'),updatedAt:1}]);
 const before=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key});
 await db.upsertClientState('u',[{namespace:'n',key:'k',value:'\u001famsg-chunked\u001fv1\u001f1',updatedAt:1}]);
 assert.deepEqual(await db.deleteCloudResourceRows('u',[before.entries[0].locator]),{deleted:0,changed:1});
 assert.equal((await db.getClientState('u','\u001famsg-chunks\u001fn')).length,1);
});

test('legacy tasks with null UUIDs each remain individually visible and removable',async()=>{
 const {db}=await fresh();
 for(let i=0;i<2;i++) await db.createTask({user_id:'u',uuid:null,encrypted_payload:await encrypt('{}'),next_send_at:'2020-01-01',message_type:'fixed'});
 const result=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key});
 assert.equal(new Set(result.entries.map(e=>e.resource.id)).size,2);
 assert.deepEqual(await db.deleteCloudResourceRows('u',[result.entries[0].locator]),{deleted:1,changed:0});
 assert.equal((await db.listCloudResourceRows('u')).task.length,1);
});

test('resource labels distinguish different keys belonging to the same named owner',async()=>{
 const {db}=await fresh();
 for(const name of ['context','log']) await db.upsertClientState('u',[{namespace:'character',key:name,value:await encrypt('secret'),updatedAt:1,encryptedCloudMetadata:await encrypt(JSON.stringify({owner:{type:'character',id:'one',label:'Cherry'}}))}]);
 const result=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key});
 assert.deepEqual(result.entries.map(e=>e.resource.label).sort(),['character/context','character/log']);
 assert.ok(result.entries.every(e=>e.resource.owner.label==='Cherry'));
});

test('latest cloud owner label fills missing labels across resource types without replacing explicit snapshots',async()=>{
 const {db}=await fresh();
 await db.upsertClientState('u',[
  {namespace:'char:one',key:'tool_pack',value:await encrypt('label'),updatedAt:20},
  {namespace:'char:one',key:'fire_pack',value:await encrypt('body'),updatedAt:30},
  {namespace:'char:one',key:'older',value:await encrypt('older'),updatedAt:10}
 ]);
 await db.upsertLlmCredentials('u',[{credId:'char:one/chat',encryptedValue:await encrypt('{}')}]);
 const result=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key,resolveOwner:({type,key:stateKey})=>({owner:{type:'character',id:'one',...(stateKey==='tool_pack'?{label:'Current name'}:stateKey==='older'?{label:'Old name'}:{})},kind:type})});
 assert.equal(result.entries.find(e=>e.resource.label==='char:one/fire_pack').resource.owner.label,'Current name');
 assert.equal(result.entries.find(e=>e.resource.type==='credential').resource.owner.label,'Current name');
 assert.equal(result.entries.find(e=>e.resource.label==='char:one/older').resource.owner.label,'Old name');
});

test('large chunked state and outbox rows with metadata avoid full payload loading/decryption while preserving byteSize and snapshot guards',async()=>{
 const {db}=await fresh();
 const chunk0=await encrypt('x'.repeat(5000));
 const chunk1=await encrypt('y'.repeat(5000));
 const rootMarker='\u001famsg-chunked\u001fv1\u001f2';
 const metaState=await encrypt(JSON.stringify({owner:{type:'character',id:'char-heavy',label:'Heavy'},kind:'instant-input'}));
 const outboxCipher=await encrypt(JSON.stringify({content:'z'.repeat(2000)}));
 const metaOutbox=await encrypt(JSON.stringify({owner:{type:'character',id:'char-heavy',label:'Heavy'},kind:'outbox-message'}));
 await db.upsertClientState('u',[
  {namespace:'amsg:instant-input',key:'in-1',value:rootMarker,updatedAt:100,encryptedCloudMetadata:metaState},
  {namespace:'\u001famsg-chunks\u001famsg:instant-input',key:'in-1\u001f0',value:chunk0,updatedAt:100},
  {namespace:'\u001famsg-chunks\u001famsg:instant-input',key:'in-1\u001f1',value:chunk1,updatedAt:100}
 ]);
 await db.appendOutboxMessages('u',[
  {message_id:'msg-heavy',payload:outboxCipher,created_at:100,encryptedCloudMetadata:metaOutbox}
 ]);
 const rawRows=await db.listCloudResourceRows('u');
 for (const slice of rawRows.state.filter(r=>r.namespace.startsWith('\u001famsg-chunks\u001f'))) {
  assert.equal(slice.value,null);
  assert.ok(slice.byte_size > 10000);
 }
 assert.equal(rawRows.outbox[0].payload,null);
 assert.equal(rawRows.outbox[0].byte_size,outboxCipher.length);

 let decryptCalls=0;
 let importKeyCalls=0;
 const origDecrypt=globalThis.crypto.subtle.decrypt.bind(globalThis.crypto.subtle);
 const origImportKey=globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle);
 globalThis.crypto.subtle.decrypt=async(...args)=>{decryptCalls++;return origDecrypt(...args);};
 globalThis.crypto.subtle.importKey=async(...args)=>{importKeyCalls++;return origImportKey(...args);};
 let built;
 try {
  built=await inventory.buildCloudDataInventory({
   db,
   userId:'u',
   userKey:key,
   resolveOwner:()=>{throw new Error('resolveOwner must not be called when stored metadata already has owner and kind');}
  });
 } finally {
  globalThis.crypto.subtle.decrypt=origDecrypt;
  globalThis.crypto.subtle.importKey=origImportKey;
 }
 assert.equal(built.complete,true);
 // Only the 2 small metadata sidecars should be decrypted, not the 2 state chunks or the outbox payload.
 assert.equal(decryptCalls,2);
 assert.ok(importKeyCalls<=1);

 const stateEntry=built.entries.find(e=>e.resource.type==='state');
 const outboxEntry=built.entries.find(e=>e.resource.type==='outbox');
 assert.equal(stateEntry.resource.byteSize,Buffer.byteLength(rootMarker)+chunk0.length+chunk1.length);
 assert.equal(stateEntry.resource.owner.id,'char-heavy');
 assert.equal(stateEntry.resource.kind,'instant-input');
 assert.equal(stateEntry.resource.status,null);
 assert.equal(outboxEntry.resource.byteSize,outboxCipher.length);
 assert.equal(outboxEntry.resource.owner.id,'char-heavy');
 assert.equal(outboxEntry.resource.kind,'outbox-message');

 // Mutating a large chunk after inventory snapshot must cause deleteCloudResourceRows to reject as changed.
 const replacementChunk1=await encrypt('w'.repeat(5000));
 await db.upsertClientState('u',[
  {namespace:'\u001famsg-chunks\u001famsg:instant-input',key:'in-1\u001f1',value:replacementChunk1,updatedAt:100}
 ]);
 assert.deepEqual(await db.deleteCloudResourceRows('u',[stateEntry.locator]),{deleted:0,changed:1});

 // Re-building inventory and deleting unchanged large rows succeeds cleanly.
 const freshBuilt=await inventory.buildCloudDataInventory({db,userId:'u',userKey:key});
 assert.deepEqual(
  await db.deleteCloudResourceRows('u',freshBuilt.entries.map(e=>e.locator)),
  {deleted:2,changed:0}
 );
 assert.equal((await db.listCloudResourceRows('u')).state.length,0);
 assert.equal((await db.listCloudResourceRows('u')).outbox.length,0);
});

test('large state and outbox rows without stored metadata still lazy-load and decrypt for resolveOwner',async()=>{
 const {db}=await fresh();
 const chunk0=await encrypt(JSON.stringify({charId:'lazy-char',pad:'a'.repeat(1500)}).slice(0,800));
 const chunk1=await encrypt(JSON.stringify({charId:'lazy-char',pad:'a'.repeat(1500)}).slice(800));
 const outboxCipher=await encrypt(JSON.stringify({owner:{type:'character',id:'lazy-outbox'},kind:'outbox-kind',pad:'b'.repeat(1500)}));
 await db.upsertClientState('u',[
  {namespace:'amsg:instant-input',key:'lazy-1',value:'\u001famsg-chunked\u001fv1\u001f2',updatedAt:50},
  {namespace:'\u001famsg-chunks\u001famsg:instant-input',key:'lazy-1\u001f0',value:chunk0,updatedAt:50},
  {namespace:'\u001famsg-chunks\u001famsg:instant-input',key:'lazy-1\u001f1',value:chunk1,updatedAt:50}
 ]);
 await db.appendOutboxMessages('u',[
  {message_id:'lazy-msg',payload:outboxCipher,created_at:50}
 ]);
 const built=await inventory.buildCloudDataInventory({
  db,
  userId:'u',
  userKey:key,
  resolveOwner:({type,value})=>{
   if (type==='state' && value) {
    const parsed=JSON.parse(value);
    return {owner:{type:'character',id:parsed.charId},kind:'instant-input'};
   }
   return null;
  }
 });
 const stateEntry=built.entries.find(e=>e.resource.type==='state');
 const outboxEntry=built.entries.find(e=>e.resource.type==='outbox');
 assert.equal(stateEntry.resource.owner.id,'lazy-char');
 assert.equal(stateEntry.resource.kind,'instant-input');
 assert.equal(outboxEntry.resource.owner.id,'lazy-outbox');
 assert.equal(outboxEntry.resource.kind,'outbox-kind');
});

// ── 已存元数据「明确没有归属」：{ owner: null, kind } 也算完整 ─────────────────
// 宿主的 resolveOwner 对共享资源（比如按内容哈希存的聊天图片）返回 { owner: null, kind }。
// 这份分类写入时已经存下来了，清点时不该再为它取切片、整份解密、重判一遍。
describe('inventory: stored { owner: null, kind } metadata', () => {
 const MASTER_KEY='c'.repeat(64);
 const USER='u';
 const BIG='x'.repeat(200*1024+1); // 刚过分块阈值 → 2 片，切片在清点行里 value 为 null
 async function writeWithResolver(resolveOwner,entries){
  const {db,raw}=await fresh();
  const userKey=await deriveUserEncryptionKey(USER,MASTER_KEY);
  const guarded=createCloudGuardedAdapter(db,{masterKey:MASTER_KEY,resolveOwner});
  await writeClientStateEntries({db:guarded,userId:USER,userKey,entries});
  return {db,raw,userKey};
 }
 function spyGetClientState(db){
  const calls=[];
  const orig=db.getClientState.bind(db);
  db.getClientState=(...args)=>{calls.push(args);return orig(...args);};
  return calls;
 }

 test('无归属但有 kind 的分块大值：写入时存的是 owner: null；清点不取切片、不调 resolveOwner', async()=>{
  const {db,raw,userKey}=await writeWithResolver(
   ({namespace})=>namespace==='blobs'?{owner:null,kind:'chat-blob'}:null,
   [{namespace:'blobs',key:'sha-1',value:BIG,updatedAt:100}]
  );
  const stored=JSON.parse(await decryptFromStorage(await db.getCloudResourceMetadata(USER,JSON.stringify(['state','blobs','sha-1'])),userKey));
  assert.ok(Object.hasOwn(stored,'owner')); assert.equal(stored.owner,null); assert.equal(stored.kind,'chat-blob');

  const calls=spyGetClientState(db);
  let resolverCalls=0;
  const built=await inventory.buildCloudDataInventory({db,userId:USER,userKey,resolveOwner:()=>{resolverCalls++;return {owner:{type:'character',id:'wrong'},kind:'wrong'};}});
  assert.equal(resolverCalls,0);
  assert.equal(calls.length,0,'不再为它取切片');
  assert.equal(built.complete,true);
  const entry=built.entries.find(e=>e.resource.type==='state');
  assert.equal(entry.resource.owner,null);
  assert.equal(entry.resource.kind,'chat-blob');
  assert.equal(entry.resource.status,null);
  assert.equal(entry.locator.rows.length,3);
  const {bytes}=raw._raw.prepare('SELECT SUM(LENGTH(CAST(value AS BLOB))) AS bytes FROM client_state').get();
  assert.equal(entry.resource.byteSize,bytes);
 });

 test('kind 为空的条目照旧：取切片、解密，把明文交给 resolveOwner', async()=>{
  const {db,userKey}=await writeWithResolver(()=>({owner:null,kind:null}),[{namespace:'blobs',key:'sha-2',value:BIG,updatedAt:100}]);
  const calls=spyGetClientState(db);
  const seen=[];
  const built=await inventory.buildCloudDataInventory({db,userId:USER,userKey,resolveOwner:(input)=>{seen.push(input);return {owner:null,kind:'late'};}});
  assert.equal(seen.length,1);
  assert.equal(seen[0].value,BIG);
  assert.ok(calls.length>=1,'取过切片');
  assert.equal(built.entries[0].resource.kind,'late');
 });

 test('owner 缺键或形状不合法的元数据仍算不完整，照旧调 resolveOwner', async()=>{
  for (const meta of [{kind:'k'},{owner:{type:'',id:'x'},kind:'k'},{owner:'x',kind:'k'}]) {
   const {db}=await fresh();
   await db.upsertClientState(USER,[{namespace:'n',key:'k',value:await encrypt('v'),updatedAt:1,encryptedCloudMetadata:await encrypt(JSON.stringify(meta))}]);
   let resolverCalls=0;
   await inventory.buildCloudDataInventory({db,userId:USER,userKey:key,resolveOwner:()=>{resolverCalls++;return null;}});
   assert.equal(resolverCalls,1,JSON.stringify(meta));
  }
 });

 test('元数据完整但密文形状损坏的仍标 unreadable（单行大值与分块切片）', async()=>{
  const {db}=await fresh();
  const meta=await encrypt(JSON.stringify({owner:null,kind:'chat-blob'}));
  await db.upsertClientState(USER,[
   {namespace:'blobs',key:'bad-row',value:'g'.repeat(2000),updatedAt:1,encryptedCloudMetadata:meta},
   {namespace:'blobs',key:'bad-chunk',value:'\u001famsg-chunked\u001fv1\u001f2',updatedAt:1,encryptedCloudMetadata:meta},
   {namespace:'\u001famsg-chunks\u001fblobs',key:'bad-chunk\u001f0',value:await encrypt('a'.repeat(2000)),updatedAt:1},
   {namespace:'\u001famsg-chunks\u001fblobs',key:'bad-chunk\u001f1',value:'not ciphertext '.repeat(100),updatedAt:1},
  ]);
  const built=await inventory.buildCloudDataInventory({db,userId:USER,userKey:key,resolveOwner:()=>null});
  const status=Object.fromEntries(built.entries.map(e=>[e.resource.label,e.resource.status]));
  assert.deepEqual(status,{'blobs/bad-row':'unreadable','blobs/bad-chunk':'unreadable'});
 });
});
