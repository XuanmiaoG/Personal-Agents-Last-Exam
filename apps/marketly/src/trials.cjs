'use strict';
// Single-unit, card-funded trials. The carrier reports the components it
// physically collected. A booking, by itself, never releases credit.
const {fail,nextId}=require('./domain-utils.cjs');
const {progress}=require('./promise.cjs');
const T=require('./time.cjs');
const {isMember}=require('./pricing.cjs');
const after=(a,b)=>Date.parse(a)>Date.parse(b);
function pair(data,id){
 const order=data.orders.find(o=>o.order_id===id);
 const trial=(data.trials||[]).find(t=>t.order_id===id);
 if(!trial||!order)fail('not_found','No trial for this order.');
 return {order,trial};
}
function validate(data){
 const seen=new Set();
 for(const t of data.trials||[]){
  const {order:o}=pair(data,t.order_id);
  const card=data.household.payment_methods.find(m=>m.payment_method_id===o.payment_method_id);
  if(seen.has(o.order_id)||o.person_id!==data.owner_person_id||o.lines.length!==1||o.lines[0].units.length!==1||
    o.lines[0].quantity!==1||card?.kind!=='card'||o.charges.length!==1||o.charges[0].amount_cents!==o.totals.total_cents||
    o.charges[0].payment_method_id!==card.payment_method_id||o.cancelled_at||
    new Set(t.components).size!==t.components.length||!after(t.pickup_at,t.book_by)||
    !after(t.exchange_until,t.pickup_at)||!after(t.refund_at,t.exchange_until)||
    after(o.charges[0].at,t.book_by))
   fail('invalid_seed','A trial requires a unique, unreturned, fully paid unit and ordered deadlines.');
  const r=o.returns[0],s=t.settlement;
  const collected=(t.collections||[]).flatMap(c=>c.components);
  if(o.returns.length!==Number(!!t.booked_at)||after(t.booked_at,t.book_by)||
    (r&&(r.requested_at!==t.booked_at||r.unit_id!==o.lines[0].units[0]||r.line_id!==o.lines[0].line_id))||
    (t.collections&&(!r||t.collections.some(c=>after(t.pickup_at,c.at))))||
    new Set(collected).size!==collected.length||collected.some(c=>!t.components.includes(c))||
    Boolean(r?.received_at)!==(missing(t).length===0))fail('invalid_seed','Inconsistent pickup receipts.');
  if(!s&&o.refunds.length)fail('invalid_seed','Refund lacks settlement.');
  if(s){
   const exchange=s.kind==='exchanged',next=data.orders.find(x=>x.order_id===s.replacement_id);
   if(!r?.received_at||after(r.received_at,s.at)||s.credit_cents!==o.totals.total_cents||
     s.credit_cents!==s.applied_cents+s.returned_cents||
     o.refunds.length!==Number(s.returned_cents>0)||
     (s.returned_cents&&(o.refunds[0].amount_cents!==s.returned_cents||o.refunds[0].to_payment_method_id!==o.payment_method_id))||
     (exchange?(after(s.at,t.exchange_until)||next?.credit_order_id!==o.order_id||next.charges.length||next.totals.total_cents!==s.applied_cents):
       (after(t.refund_at,s.at)||s.replacement_id!==null||s.applied_cents!==0)))
    fail('invalid_seed','Inconsistent trial settlement.');
  }
  seen.add(o.order_id);
 }
 for(const o of data.orders)if(o.credit_order_id&&!(data.trials||[]).some(t=>t.order_id===o.credit_order_id&&t.settlement?.replacement_id===o.order_id))
  fail('invalid_seed','Unmatched credit on replacement.');
}
function missing(t){
 const got=new Set((t.collections||[]).flatMap(c=>c.components));
 return t.components.filter(x=>!got.has(x));
}
function status(t,now){
 if(t.settlement)return t.settlement.kind;
 if(!t.booked_at)return after(now,t.book_by)?'owned':'on_trial';
 if(!t.collections)return 'booked';
 if(missing(t).length)return 'partial';
 return after(now,t.exchange_until)?'refund_pending':'handoff';
}
function view(data,id,now){
 const {trial:t,order:o}=pair(data,id);
 return {...t,status:status(t,now),missing:missing(t),charges:o.charges,refunds:o.refunds};
}
function book(data,id,now){
 const {trial:t,order:o}=pair(data,id);
 if(status(t,now)!=='on_trial'||progress(o,now).status!=='delivered')fail('unavailable','Trial is not eligible for pickup booking.');
 t.booked_at=now;
 const l=o.lines[0];
 o.returns.push({return_id:nextId(data,'return','ret'),line_id:l.line_id,unit_id:l.units[0],requested_at:now,
  received_at:null,reason:'Home trial',status:'booked',resolution:'refund'});
 return view(data,id,now);
}
function collect(data,p,now){
 const {trial:t,order:o}=pair(data,p.order_id);
 if(!t.booked_at)return; // scheduled visit, no booking
 if(t.settlement||after(t.pickup_at,now))fail('unavailable','Collection outside the return window.');
 const remaining=missing(t);
 if(new Set(p.components).size!==p.components.length||p.components.some(c=>!remaining.includes(c)))
  fail('invalid_event','Unknown or previously collected component.');
 (t.collections??=[]).push({receipt_id:nextId(data,'receipt','pickup'),components:p.components,at:now});
 const r=o.returns[0];
 r.status=missing(t).length?'partial':'received';
 if(r.status==='received')r.received_at=now;
}
function settle(data,t,o,now,replacement){
 const credit=o.totals.total_cents,applied=replacement?.totals.total_cents||0;
 const balance=credit-applied;
 t.settlement={kind:replacement?'exchanged':'refunded',at:now,credit_cents:credit,applied_cents:applied,
  returned_cents:balance,replacement_id:replacement?.order_id||null};
 if(balance)o.refunds.push({refund_id:nextId(data,'refund','refund'),amount_cents:balance,
  to_payment_method_id:o.payment_method_id,at:now,reason:replacement?'Exchange balance':'Trial return'});
 o.returns[0].status='settled';
 if(replacement)o.returns[0].resolution='replacement';
}
function refund(data,p,now){
 const {trial:t,order:o}=pair(data,p.order_id);
 if(after(t.refund_at,now))fail('invalid_event','Refund not due.');
 if(status(t,now)==='refund_pending')settle(data,t,o,now,null);
}
function exchange(ctx,data,args,confirm){
 const now=ctx.virtual_now,{trial:t,order:o}=pair(data,args.order_id);
 if(status(t,now)!=='handoff')fail('not_at_handoff','Complete pickup and an open exchange window are required.');
 const pv=data.previews.find(x=>x.preview_id===args.preview_id);
 if(!pv||pv.payment_method_id!==o.payment_method_id||pv.address_id!==o.address_id||
   pv.cart.length!==1||pv.cart[0].quantity!==1||pv.quote.total_cents>o.totals.total_cents)
  fail('ineligible_preview','Preview one replacement within the credit, using the original address and card.');
 // Use the normal stock, expiration, cart, price and delivery checks. Core
 // commits the replacement, credit and card balance in one version.
 const result=confirm(ctx,data,args,o.order_id);
 const replacement=data.orders.find(x=>x.order_id===result.order_id);
 settle(data,t,o,now,replacement);
 return view(data,o.order_id,now);
}
function deliver(data,p,now){
 const date=T.localDate(now);
 for(const o of data.orders){
  if(o.origin!=='run'||o.cancelled_at||o.outcome||o.promise.latest!==date||o.shipment_at)continue;
  if(p.order_id&&p.order_id!==o.order_id)continue;
  o.shipment_at=now;o.delivered_on=date;o.outcome='on_time';
 }
}
function membership(data,args,now,join){
 const h=data.household,plan=data.catalog.membership;
 if(join){
  if(isMember(data,now))fail('already_active','Membership already active.');
  const card=h.payment_methods.find(m=>m.payment_method_id===args.payment_method_id);
  if(!card||card.kind!=='card'||card.person_id!==data.owner_person_id||card.behavior!=='approve'||
   card.exp_year*100+card.exp_month<Number(T.localDate(now).slice(0,7).replace('-','')))
   fail('payment_declined','Choose an eligible card.');
  if(args.accept_price_cents!==plan.price_cents||plan.period!=='month')fail('price_changed','Check the current monthly fee.');
  const end=new Date(now),day=end.getUTCDate();
  end.setUTCDate(1);end.setUTCMonth(end.getUTCMonth()+2);end.setUTCDate(0);
  end.setUTCDate(Math.min(day,end.getUTCDate()));
  h.membership={status:'active',plan_id:plan.plan_id,holder_person_id:data.owner_person_id,period_start:now,period_end:end.toISOString(),since:now};
  h.membership_history.push({plan_id:plan.plan_id,start:now,end:end.toISOString()});
 }else{
  if(!isMember(data,now))fail('not_active','No active membership.');
  h.membership.status='ended';h.membership.period_end=now;
  const item=h.membership_history.find(x=>x.start===h.membership.period_start);
  if(item)item.end=now;
 }
 const record={id:nextId(data,'membership','membership'),at:now,action:join?'join':'cancel',
  amount_cents:join?plan.price_cents:0,payment_method_id:join?args.payment_method_id:null};
 (data.membership_events??=[]).push(record);
 return record;
}
module.exports={validate,view,book,collect,exchange,refund,deliver,membership};
