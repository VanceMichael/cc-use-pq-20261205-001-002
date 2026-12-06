import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cutFor,harness,intake,measurements,pattern,proposal,roll} from './harness.js';
import type {Harness} from './harness.js';

const striped=(id:string,shade:string,origin:number,repeat=1400,unitPrice=700,length=9000)=>
  ({...roll(id,'silk',shade,length,unitPrice),stripe:{repeat,origin}});

// Two separate sleeves over one body so the seams can pair, plus an inner liner.
const pairPattern=(id='p1',revision=1,fittings=2)=>({
  ...pattern(id,revision,fittings),
  parts:[
    {code:'body',kind:'body',axis:'chest',minimum:600,maximum:1500,allowance:20,increment:20,
      baseLength:580,clothClass:'silk',shadeGroup:'shell'},
    {code:'left',kind:'sleeves',axis:'arm',minimum:300,maximum:1500,allowance:20,increment:20,
      baseLength:580,clothClass:'silk',shadeGroup:'shell'},
    {code:'right',kind:'sleeves',axis:'arm',minimum:300,maximum:1500,allowance:20,increment:20,
      baseLength:580,clothClass:'silk',shadeGroup:'shell'},
    {code:'inside',kind:'lining',axis:'chest',minimum:600,maximum:1500,allowance:20,increment:20,
      baseLength:580,clothClass:'lining',shadeGroup:null}
  ]
});

async function substitutionCase(h:Harness,garments=1) {
  await h.command('manager1','pattern-add',pairPattern());
  await h.command('stock1','roll-add',striped('greenA','green',100));
  await h.command('stock1','roll-add',striped('greenB','green',300,1400,900,4000));
  await h.command('stock1','roll-add',striped('teal','teal',300,1400,750,4000));
  await h.command('stock1','roll-add',roll('l1','lining','white',16000,300));
  await h.command('desk1','order-open',intake());
  await h.command('fit1','measure',measurements());
  const offer=await h.command('desk1','quote-offer',proposal('q1','o1','m1',garments));
  await h.command('desk1','quote-accept',{order:'o1',quote:'q1'});
  const deposit=offer.quote.deposit;
  await h.command('cash1','payment',{id:'pay1',order:'o1',amount:deposit,method:'card',externalRef:'card-1'});
  return offer;
}

test('按部件记实裁：衣身与左袖落剪后右袖仍待替代，已切部分保留',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const offer=await substitutionCase(h);
  const body=offer.pieces.find((p:any)=>p.part==='body');
  const left=offer.pieces.find((p:any)=>p.part==='left');
  const right=offer.pieces.find((p:any)=>p.part==='right');
  const first=await h.command('cut1','cut',{...cutFor(offer),parts:['body','left'],
    checkedPieces:[body.id,left.id]});
  assert.equal(first.state,'cutting');
  assert.deepEqual(first.remaining,['inside','right']);
  assert.deepEqual(first.cut.map((p:any)=>p.part),['body','left']);
  assert.equal(first.cut[1].stripeRepeat,1400);
  assert.equal(first.cut[1].stripePhase,(((left.start-100)%1400)+1400)%1400);
  const sliced=await h.query('cut1','orders/o1/production');
  assert.equal(sliced.garments[0].pieces.find((p:any)=>p.part==='right').state,'reserved');
  const again=await h.command('cut1','cut',{...cutFor(offer,1,'assembly-1b'),parts:['body','left'],
    checkedPieces:[body.id,left.id]},'already-cut');
  assert.equal(again.error,'already-cut');
});

test('替代只针对具体未裁部件，原色批连续余段延续已切花位',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const offer=await substitutionCase(h);
  const body=offer.pieces.find((p:any)=>p.part==='body');
  const left=offer.pieces.find((p:any)=>p.part==='left');
  const right=offer.pieces.find((p:any)=>p.part==='right');
  await h.command('cut1','cut',{...cutFor(offer),parts:['body','left'],
    checkedPieces:[body.id,left.id]});
  await h.command('stock1','roll-defect',{roll:right.roll,start:right.start+40,
    end:right.start+90,reason:'布段中间有跳纱'});
  // The rest of greenA can only serve this order; greenB remains a whole roll.
  await h.command('stock1','roll-defect',{roll:'greenA',start:right.end,end:9000,
    reason:'卷尾余段不可用'});
  const candidates=await h.command('stock1','substitute-candidates',{order:'o1',part:'right'});
  assert.deepEqual(candidates.pieces.map((p:any)=>p.piece),[right.id]);
  assert.ok(candidates.pieces[0].sameShade.some((v:any)=>v.roll==='greenB'));
  // The board shows the real obstruction: the old sleeve cannot be cut, and
  // no alternative has been confirmed yet.
  const pending=await h.query('stock1','stock/bund');
  assert.equal(pending.find((r:any)=>r.id==='greenA').reservations
    .find((r:any)=>r.start===right.start).state,'reserved');
  const proposed=await h.command('stock1','substitute-propose',{id:'sub1',order:'o1',garment:1,
    piece:right.id,length:right.end-right.start,stripe:'carry',reason:'右袖布段有跳纱'});
  assert.equal(proposed.substitution.sameShade,true);
  assert.equal(proposed.substitution.state,'proposed');
  assert.ok(proposed.substitution.partner);
  assert.equal(((proposed.substitution.stripePhase-left.stripePhase)%1400+1400)%1400,0);
  const state=await h.query('cut1','orders/o1/production');
  assert.equal(state.garments[0].pieces.find((p:any)=>p.part==='body').state,'cut');
  assert.ok(state.garments[0].waitingSubstitutions.includes('sub1'));
  const stock=await h.query('stock1','stock/bund');
  assert.ok(stock.find((r:any)=>r.id==='greenB')
    .reservations.some((r:any)=>r.state==='held'&&r.start===proposed.piece.start));
  // Both the old and the new range stay claimed until the swap is effective.
  const oldRoll=stock.find((r:any)=>r.id==='greenA');
  assert.equal(oldRoll.reservations.find((r:any)=>r.start===right.start).state,'reserved');
  // Confirmation is the only moment both claims change together.
  const confirmed=await h.command('desk1','substitute-confirm',{id:'sub1'});
  assert.equal(confirmed.substitution.state,'confirmed');
  const after=await h.query('stock1','stock/bund');
  const fresh=after.find((r:any)=>r.id==='greenB');
  assert.ok(fresh.reservations.some((r:any)=>r.state==='reserved'&&r.start===proposed.piece.start));
  const old=after.find((r:any)=>r.id==='greenA');
  assert.equal(old.reservations.some((r:any)=>r.start===right.start&&r.state==='reserved'),false);
  const view=await h.query('cut1','orders/o1/cloth');
  const items=view.rolls.flatMap((r:any)=>r.items);
  assert.equal(items.filter((r:any)=>r.part==='right'&&r.currentCanCut).length,1);
  // The effective replacement can now be recorded on the same assembly ticket.
  await h.command('cash1','payment',{id:'pay3',order:'o1',
    amount:offer.quote.total-offer.quote.deposit,method:'card',externalRef:'card-3'});
  const later=await h.command('cut1','cut',{...cutFor(offer,1,'assembly-1'),parts:['right'],
    checkedPieces:[`sub1:right`]});
  assert.deepEqual(later.ticket.changes,['body','left','right']);
  assert.equal(later.remaining.length,1);
  // The sewing ticket then starts with all three outer parts recorded.
  const began=await h.command('cut1','ticket-start',{ticket:'assembly-1'});
  assert.equal(began.state,'started');
});

test('外观接近的异色批不能只因同色放行，须顾客同意、可搭配并记录价差',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const offer=await substitutionCase(h);
  const body=offer.pieces.find((p:any)=>p.part==='body');
  const left=offer.pieces.find((p:any)=>p.part==='left');
  const right=offer.pieces.find((p:any)=>p.part==='right');
  const size=right.end-right.start;
  await h.command('cut1','cut',{...cutFor(offer),parts:['body','left'],
    checkedPieces:[body.id,left.id]});
  // Defect only the outer sleeve; the lining is untouched.
  await h.command('stock1','roll-defect',{roll:right.roll,start:right.start,
    end:right.start+40,reason:'边缘断经'});
  // With no same-batch remnant left, the near-looking teal batch still may not
  // pass without consent and an agreed, price-matching difference.
  await h.command('stock1','roll-defect',{roll:'greenA',start:right.end,end:9000,
    reason:'卷尾余段已有其他用途'});
  await h.command('stock1','roll-defect',{roll:'greenB',start:0,end:4000,reason:'整卷预留给另一单'});
  await h.command('stock1','substitute-propose',{id:'subx',order:'o1',garment:1,
    piece:right.id,length:size,stripe:'carry',match:'garment-approved',
    consent:'顾客在柜台同意换成相近色批',priceDelta:0},'substitution-price');
  const delta=Math.ceil(size*750/1000)-Math.ceil(size*700/1000);
  const proposed=await h.command('stock1','substitute-propose',{id:'suby',order:'o1',garment:1,
    piece:right.id,length:size,stripe:'carry',match:'garment-approved',
    consent:'顾客在柜台同意换成相近色批',priceDelta:delta});
  assert.equal(proposed.substitution.sameShade,false);
  assert.equal(proposed.substitution.newShade,'teal');
  assert.equal(proposed.substitution.priceDelta,delta);
  assert.ok(proposed.substitution.partner);
  const confirmed=await h.command('desk1','substitute-confirm',{id:'suby',expectedPrice:delta});
  assert.equal(confirmed.quote.delta,delta);
  const money=await h.query('cash1','orders/o1/money');
  assert.equal(money.total,offer.quote.total+delta);
  assert.equal(money.balance,money.total-money.net);
  const summary=await h.query('desk1','orders/o1/substitutions');
  assert.equal(summary[0].consent,'顾客在柜台同意换成相近色批');
});

test('两笔替代争用同色卷余段，先确认者得段，后到者被拒而不发放落剪资格',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const offer=await substitutionCase(h);
  const body=offer.pieces.find((p:any)=>p.part==='body');
  const left=offer.pieces.find((p:any)=>p.part==='left');
  const right=offer.pieces.find((p:any)=>p.part==='right');
  await h.command('desk1','order-open',intake('o2','c2'));
  await h.command('fit1','measure',measurements('m2','c2'));
  // The second order only holds the last clean sleeve run on greenB.
  const second=await h.command('desk1','quote-offer',proposal('q2','o2','m2'));
  await h.command('desk1','quote-accept',{order:'o2',quote:'q2'});
  await h.command('cash1','payment',{id:'pay2',order:'o2',amount:second.quote.deposit,
    method:'card',externalRef:'card-2'});
  await h.command('cut1','cut',{...cutFor(offer),parts:['body','left'],
    checkedPieces:[body.id,left.id]});
  const otherSleeve=second.pieces.find((p:any)=>p.part==='right');
  // Both orders' reserved rights sit on flawed stretches of the same green.
  for(const p of [right,otherSleeve]){
    await h.command('stock1','roll-defect',{roll:p.roll,start:p.start+20,end:p.start+60,
      reason:'同一卷上有一段明显瑕疵'});
  }
  // The rest of greenA is unusable, so greenB is the only clean same-batch run.
  await h.command('stock1','roll-defect',{roll:'greenA',start:5080,end:9000,
    reason:'卷尾余段不可用'});
  const one=await h.command('stock1','substitute-propose',{id:'oa',order:'o1',garment:1,
    piece:right.id,length:right.end-right.start,reason:'同卷有瑕疵'});
  assert.equal(one.substitution.part,'right');
  assert.equal(one.substitution.garment,1);
  // Order two may not poach that held run, and its own working range is gone.
  await h.command('stock1','substitute-propose',{id:'ob',order:'o2',garment:1,
    piece:otherSleeve.id,length:otherSleeve.end-otherSleeve.start,reason:'同卷有瑕疵'},
    'substitution-short');
  const first=await h.command('desk1','substitute-confirm',{id:'oa'});
  assert.equal(first.substitution.state,'confirmed');
  const stock=await h.query('stock1','stock/bund');
  const used=stock.find((r:any)=>r.id==='greenB');
  assert.equal(used.reservations.filter((r:any)=>r.state==='reserved').length,1);
  // The loser keeps its damaged range and no cut right; nothing was double-issued.
  const loser=await h.query('desk1','orders/o2/production');
  assert.deepEqual(loser.awaitingCut,[]);
  const loserSleeve=(await h.query('stock1','orders/o2/cloth')).rolls
    .flatMap((r:any)=>r.items).find((r:any)=>r.part==='right');
  assert.equal(loserSleeve.currentCanCut,false);
});

test('未生效替代时库房、裁剪台和柜台读同一个阻塞；无关衣件照常办理',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const offer=await substitutionCase(h,2);
  const body1=offer.pieces.find((p:any)=>p.part==='body'&&p.garment===1);
  const left1=offer.pieces.find((p:any)=>p.part==='left'&&p.garment===1);
  const right1=offer.pieces.find((p:any)=>p.part==='right'&&p.garment===1);

  await h.command('cut1','cut',{...cutFor(offer,1),parts:['body','left'],
    checkedPieces:[body1.id,left1.id]});
  await h.command('stock1','roll-defect',{roll:right1.roll,start:right1.start+20,
    end:right1.start+60,reason:'卷上跳纱'});
  await h.command('stock1','substitute-propose',{id:'hold',order:'o1',garment:1,
    piece:right1.id,length:right1.end-right1.start,reason:'卷上跳纱'});
  // All three boards point at the same pending substitution and no cut right.
  const production=await h.query('cut1','orders/o1/production');
  assert.equal(production.awaitingCut.includes(1),false);
  assert.ok(production.garments[0].waitingSubstitutions.includes('hold'));
  const cloth=await h.query('stock1','orders/o1/cloth');
  assert.deepEqual(cloth.substitutions.map((s:any)=>s.id),['hold']);
  const desk=await h.query('manager1','workroom/bund?until=60500');
  const blocked=desk.tickets.find((m:any)=>m.order==='o1'&&m.garment===1);
  assert.ok(blocked.substitution.some((s:any)=>s.id==='hold'));
  assert.ok(blocked.blockers.includes('hold'));
  assert.equal(blocked.actionable,false);
  // The second garment has its own intact pieces and can still be cut.
  const pieces2=offer.pieces.filter((p:any)=>p.garment===2);
  const other=await h.command('cut1','cut',{...cutFor(offer,2),parts:['body','left','right'],
    checkedPieces:pieces2.filter((p:any)=>p.part!=='inside').map((p:any)=>p.id)});
  assert.equal(other.state,'cutting');
  assert.deepEqual(other.remaining,['inside']);
  // The lining of garment one is an unrelated part and may be cut too.
  const inner=offer.pieces.find((p:any)=>p.part==='inside');
  await h.command('cut1','cut',{...cutFor(offer,1),parts:['inside'],checkedPieces:[inner.id]});
  // Withdrawal clears the block and returns the old range to a usable record.
  const back=await h.command('stock1','substitute-withdraw',{id:'hold',reason:'余段退回重检'});
  assert.equal(back.substitution.state,'withdrawn');
  const cleared=await h.query('cut1','orders/o1/production');
  assert.equal(cleared.garments[0].waitingSubstitutions.length,0);
  // The old sleeve range is still defective, so cutting all of it is honestly refused.
  await h.command('cut1','cut',{...cutFor(offer,1,'assembly-1'),parts:['right'],
    checkedPieces:[right1.id]},'cut-stock');
});
