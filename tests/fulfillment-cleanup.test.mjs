import test from 'node:test';
import assert from 'node:assert/strict';
import { classifySku, scanTargets, scanOrderTargets, verifyTarget, fulfillTarget, createPreviewToken, readPreviewToken } from '../app/lib/fulfillment-cleanup.server.js';
import { defaultScanDates } from '../app/lib/scan-dates.js';
const page = (nodes, cursor = null) => ({nodes,pageInfo:{hasNextPage:!!cursor,endCursor:cursor}});
const line = (id,sku,name='Fee',remainingQuantity=1) => ({id,remainingQuantity,lineItem:{id:`line-${id}`,sku,name,currentQuantity:1,fulfillableQuantity:1}});
const fo=(id,lines,status='OPEN')=>({id,status,lineItems:page(lines)});
const order=(id,fos,extra={})=>({id,name:id,createdAt:'2026-12-15T00:00:00Z',cancelledAt:null,displayFinancialStatus:'PAID',fulfillmentOrders:page(fos),...extra});
const response = data => ({json:async()=>({data})});
test('all seven approved SKUs, Navidium, no broad dropship matching',()=>{
 for(const x of ['', '-1','-2','-3','-5','-10','-20']) assert.equal(classifySku(` drop-ship-fee${x} `),'DROPSHIP');
 assert.equal(classifySku('NVDPROTECTION123'),'NAVIDIUM');
 for(const x of ['DROP-SHIP-FEE-999','DROP-SHIP-TENT','',null]) assert.equal(classifySku(x),null);
});
test('year-to-date defaults roll over automatically',()=>{
 assert.deepEqual(defaultScanDates(new Date('2026-12-16T12:00:00Z'),true),{startDate:'2026-01-01',endDate:'2026-12-16'});
 assert.deepEqual(defaultScanDates(new Date('2027-01-01T12:00:00Z'),true),{startDate:'2027-01-01',endDate:'2027-01-01'});
});
test('scan paginates orders and nested lines, skips cancelled/refunded and flags custom fees',async()=>{
 const a=order('o1',[{...fo('fo1',[]),lineItems:page([line('1','DROP-SHIP-FEE-3'),line('2','TENT'),line('3','','Drop ship fee')],'line-next')}]);
 const b=order('o2',[fo('fo2',[line('4','DROP-SHIP-FEE-2')])],{cancelledAt:'2026-12-15'});
 const c=order('o3',[fo('fo3',[line('5','DROP-SHIP-FEE-1')])]);
 const admin={graphql:async(q,{variables:v})=>{
 if(q.includes('CleanupMoreLines'))return response({fulfillmentOrder:{lineItems:page([line('6','NVDPROTECTION123')])}});
 assert.match(v.query,/2026-12-17T00:00:00Z/);
 return response({orders:v.after?page([c]):page([a,b],'next')});
 }};
 const r=await scanTargets(admin,{startDate:'2026-01-01',endDate:'2026-12-17',includeNavidium:false});
 assert.deepEqual(r.eligible.map(x=>x.sku),['DROP-SHIP-FEE-3','DROP-SHIP-FEE-1']);assert.equal(r.exceptions.length,2);assert.equal(r.diagnostics.ordersScanned,3);assert.equal(r.diagnostics.unapprovedFeeLines,1);
});
test('single order scanner uses same allowlist and paginates fulfillment orders',async()=>{
 const admin={graphql:async(q)=>q.includes('CleanupMoreFulfillmentOrders')?response({order:{fulfillmentOrders:page([fo('f2',[line('2','DROP-SHIP-FEE-2')])])}}):response({order:{...order('o',[fo('f1',[line('1','DROP-SHIP-FEE-1')])]),fulfillmentOrders:page([fo('f1',[line('1','DROP-SHIP-FEE-1')])],'more')}})};
 const r=await scanOrderTargets(admin,'o');assert.equal(r.eligible.length,2);
});
test('preview rejects another shop and tampering',()=>{
 process.env.SHOPIFY_API_SECRET='mock-test-secret';const t=createPreviewToken([{sku:'DROP-SHIP-FEE-3'}],'dealer.myshopify.com');assert.equal(readPreviewToken(t,'dealer.myshopify.com').length,1);assert.throws(()=>readPreviewToken(t,'retail.myshopify.com'));assert.throws(()=>readPreviewToken(t+'x','dealer.myshopify.com'));
});
test('verification blocks merchandise, caps quantity; mutation sends only one reviewed line with no notification',async()=>{
 const target={type:'DROPSHIP',sku:'DROP-SHIP-FEE-3',orderId:'o',fulfillmentOrderId:'f',fulfillmentLineItemId:'1',remainingQuantity:5};
 let sku=target.sku;const admin={graphql:async(q,{variables:v})=>{
 if(q.includes('mutation')){assert.deepEqual(v.fulfillment,{notifyCustomer:false,lineItemsByFulfillmentOrder:[{fulfillmentOrderId:'f',fulfillmentOrderLineItems:[{id:'1',quantity:1}]}]});return response({fulfillmentCreate:{fulfillment:{id:'done',status:'SUCCESS'},userErrors:[]}})};
 return response({fulfillmentOrder:{id:'f',status:'OPEN',order:order('o',[]),lineItems:page([line('1',sku),line('2','TENT')])}});
 }};
 const result=await verifyTarget(admin,target);assert.equal(result.quantity,1);assert.equal((await fulfillTarget(admin,target,result.quantity)).success,true);sku='TENT';assert.equal((await verifyTarget(admin,target)).ok,false);
});
test('API errors are surfaced instead of false zero',async()=>{
 const admin={graphql:async()=>({json:async()=>({errors:[{message:'Access denied'}]})})};await assert.rejects(()=>scanTargets(admin,{startDate:'2026-01-01',endDate:'2026-12-17'}),/Access denied/);
});
