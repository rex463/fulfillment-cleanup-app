import test from 'node:test';
import assert from 'node:assert/strict';
import { createBulkJob, nextBulkBatch, settleBulkBatch, isBulkActive } from '../app/lib/bulk-cleanup.js';
const make = n => createBulkJob(Array.from({length:n}, (_,i)=>({fulfillmentLineItemId:`gid:${i}`})), 'signed-token', 'dealer.myshopify.com');
const result = (ids, state='FULFILLED') => ({mode:'fulfill',results:ids.map(fulfillmentLineItemId=>({fulfillmentLineItemId,result:state}))});
const advance = (job, state) => {const ids=nextBulkBatch(job); return settleBulkBatch(job,ids,result(ids,state));};
test('525 items are processed in exactly 21 non-overlapping batches of at most 25',()=>{
  let job=make(525), batches=0;
  while(job.phase==='running'){ assert.ok(nextBulkBatch(job).length<=25); job=advance(job); batches++; }
  assert.equal(batches,21); assert.equal(job.phase,'completed'); assert.equal(job.offset,525); assert.equal(new Set(job.results.map(x=>x.fulfillmentLineItemId)).size,525);
});
test('partial final batch and skipped items are counted accurately',()=>{
  let job=advance(make(26),'SKIPPED'); assert.equal(nextBulkBatch(job).length,1); job=advance(job); assert.equal(job.results.filter(x=>x.result==='SKIPPED').length,25); assert.equal(job.phase,'completed');
});
test('pause preserves offset and resume uses next batch',()=>{
  let job=advance({...make(60),phase:'pausing'}); assert.equal(job.phase,'paused'); assert.equal(job.offset,25); assert.ok(isBulkActive(job)); job=advance({...job,phase:'running'}); assert.equal(job.offset,50); assert.equal(nextBulkBatch(job)[0],'gid:50');
});
test('cancel stops after in-flight batch',()=>{const job=advance({...make(60),phase:'cancelling'}); assert.equal(job.phase,'cancelled'); assert.equal(job.offset,25); assert.equal(isBulkActive(job),false);});
test('any error stops future batches and retains confirmed rows',()=>{const job=advance(make(60),'ERROR'); assert.equal(job.phase,'stopped'); assert.equal(job.results.length,25); assert.equal(job.offset,25);});
test('unknown response, wrong IDs and expired token stop without counting unconfirmed results',()=>{
  const job=make(60), ids=nextBulkBatch(job);
  for(const response of [null,{error:'Preview expired'},result(ids.slice(1)),result(ids.map(x=>x+'wrong'))]){const stop=settleBulkBatch(job,ids,response); assert.equal(stop.phase,'stopped'); assert.equal(stop.offset,0); assert.equal(stop.results.length,0);}
});
test('dedupes preview IDs and rejects missing token/shop/IDs',()=>{assert.equal(createBulkJob([{fulfillmentLineItemId:'x'},{fulfillmentLineItemId:'x'}],'t','s').ids.length,1); assert.throws(()=>createBulkJob([{fulfillmentLineItemId:''}],'t','s')); assert.throws(()=>createBulkJob([{fulfillmentLineItemId:'x'}],'','s'));});
