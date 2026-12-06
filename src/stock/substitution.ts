import type {Context, Piece, Roll, Substitution} from '../model.js';
import type {Ledger} from '../ledger.js';
import {atLocation, choice, key, number, object, requireThat, role, text} from '../input.js';
import {acceptedQuote, orderFor, quotePieces} from '../orders/commitments.js';
import {freeRanges, pieceCost, stripePhase, usablePiece} from './intervals.js';

interface Candidate {
  roll: Roll;
  start: number;
  length: number;
  phase: number | null;
  witness: string | null;
}

// Only trimmed, defect-free contiguous runs are real remnants. Defect blocks
// are excluded, and so is every live range except the old piece this
// replacement is meant to take over: this order's other parts, other orders'
// reservations and unexpired holds all still claim their cloth.
interface Run {
  roll: Roll;
  start: number;
  end: number;
}

function remnants(store: Ledger, ctx: Context, old: Piece, oldRoll: Roll, length: number,
                  accept: (roll: Roll) => boolean): Run[] {
  const claiming = store.list('pieces').filter(piece => {
    if (piece.id === old.id) return false;
    if (piece.state === 'released' || piece.replacedBy !== null) return false;
    const quote = store.get('quotes', piece.quote);
    if (piece.state === 'held') return quote.state === 'accepted' || quote.expires > ctx.at;
    return true;
  }).map(piece => ({roll: piece.roll, start: piece.start, end: piece.end}));
  return store.list('rolls', oldRoll.location).filter(roll =>
    roll.state === 'available' && roll.clothClass === oldRoll.clothClass && accept(roll))
    .flatMap(roll => freeRanges(roll.length, [...roll.blocks,
      ...claiming.filter(v => v.roll === roll.id).map(v => ({start: v.start, end: v.end}))])
      .filter(v => v.end - v.start >= length)
      .map(v => ({roll, start: v.start, end: v.end})));
}

// A cut may begin anywhere in a free run, not only at its left edge. When a
// partner part is already cut, offer the exact offsets whose stripe phase
// continues it; the plain run start stays available for un-striped cloth.
function placements(runs: Run[], length: number, witnesses: readonly Witness[],
                    partKind: string | null): Candidate[] {
  const out: Candidate[] = [];
  // When a same-kind part is already cut, continue that one first; the body
  // seam is only a fallback.
  const ordered = [...witnesses].sort((a, b) =>
    Number(a.kind === partKind) - Number(b.kind === partKind) || a.part.localeCompare(b.part));
  for (const run of runs) {
    const offered = new Set<number>();
    const add = (start: number, witness: Witness | null) => {
      if (start < run.start || start + length > run.end || offered.has(start)) return;
      offered.add(start);
      out.push({roll: run.roll, start, length, phase: stripePhase(run.roll, start),
        witness: witness?.id ?? null});
    };
    // A striped roll is only offered at offsets that continue a cut part; the
    // bare run start exists solely for un-striped cloth.
    if (run.roll.stripe === null) {
      if (witnesses.length === 0) add(run.start, null);
      continue;
    }
    for (const witness of ordered) {
      const repeat = run.roll.stripe.repeat;
      if (witness.stripeRepeat !== repeat) continue;
      const phase = stripePhase(run.roll, run.start);
      if (phase === null || witness.stripePhase === null) continue;
      add(run.start + (((witness.stripePhase - phase) % repeat) + repeat) % repeat, witness);
    }
  }
  return out;
}

function sameShade(store: Ledger, ctx: Context, old: Piece, oldRoll: Roll, length: number,
                   witnesses: readonly Witness[], partKind: string | null) {
  return placements(remnants(store, ctx, old, oldRoll, length, roll => roll.shade === oldRoll.shade),
    length, witnesses, partKind)
    .sort((a, b) => a.roll.id.localeCompare(b.roll.id) || b.start - a.start);
}

function otherShade(store: Ledger, ctx: Context, old: Piece, oldRoll: Roll, length: number,
                    witnesses: readonly Witness[], partKind: string | null) {
  return placements(remnants(store, ctx, old, oldRoll, length, roll => roll.shade !== oldRoll.shade),
    length, witnesses, partKind)
    .sort((a, b) => a.roll.unitPrice - b.roll.unitPrice ||
      a.roll.id.localeCompare(b.roll.id) || b.start - a.start);
}

export interface Witness extends Piece {
  kind: string;
}

// Parts of the same garment already cut and carrying a confirmed stripe
// position. A replacement sleeve must reach the seam of one of these at the
// same phase, even when the shade itself looks alike. The kind is carried
// along so the opposite sleeve is preferred over the body when both align.
export function stripeWitnesses(store: Ledger, order: string, garment: number,
                                part: string): Witness[] {
  return store.list('pieces').filter(piece => {
    if (piece.garment !== garment || piece.part === part || piece.state !== 'cut') return false;
    if (piece.stripeRepeat === null || piece.stripePhase === null) return false;
    return store.get('quotes', piece.quote).order === order;
  }).map(piece => {
    const quote = store.get('quotes', piece.quote);
    const pattern = store.get('patterns', quote.pattern);
    const found = pattern.parts.find(v => v.code === piece.part);
    return {...piece, kind: found?.kind ?? 'trim'};
  });
}

// The pattern part kind for a code, taken from the quote being worked on.
function witnessKind(store: Ledger, order: string, part: string) {
  const quote = acceptedQuote(store, store.get('orders', order));
  return store.get('patterns', quote.pattern).parts.find(v => v.code === part)?.kind ?? null;
}

function aligns(candidate: Candidate, witness: Piece) {
  return candidate.phase === witness.stripePhase;
}

function partnerFor(store: Ledger, order: string, garment: number, part: string,
                    candidate: Candidate, wanted?: string) {
  const kind = witnessKind(store, order, part);
  const cut = stripeWitnesses(store, order, garment, part);
  if (wanted !== undefined) {
    const row = cut.find(piece => piece.id === wanted);
    requireThat(row, 'substitution-pair','配对裁片须是本件已切且带花位的部位');
    requireThat(row.stripeRepeat === candidate.roll.stripe?.repeat && aligns(candidate, row),
      'substitution-stripe','替代段花位无法延续已切部位的条纹');
    return row;
  }
  const fitting = cut.filter(piece => piece.stripeRepeat === candidate.roll.stripe?.repeat &&
    aligns(candidate, piece));
  return fitting.find(piece => kind !== null && piece.kind === kind) ??
    fitting[0] ?? null;
}

interface Divergence {
  approved: boolean;
  consent: string | null;
}

function readDivergence(d: Record<string, unknown>): Divergence {
  if (d.match === undefined || d.match === null || d.match === 'same-batch') {
    requireThat(d.consent === undefined,'substitution-consent','同色批替代不记录跨批同意',400);
    requireThat(d.priceDelta === undefined,'substitution-price','同色批替代登记价差时须注明色批搭配',400);
    return {approved: false, consent: null};
  }
  requireThat(d.match === 'garment-approved','choice','选项无效：色批搭配',400);
  return {approved: true, consent: text(d.consent,'顾客同意凭据')};
}

function pickCandidate(store: Ledger, ctx: Context, order: string, garment: number, old: Piece,
                       oldRoll: Roll, length: number, divergence: Divergence, wanted?: string) {
  const cut = stripeWitnesses(store, order, garment, old.part);
  const kind = witnessKind(store, order, old.part);
  const pool = divergence.approved
    ? [...sameShade(store, ctx, old, oldRoll, length, cut, kind),
      ...otherShade(store, ctx, old, oldRoll, length, cut, kind)]
      .sort((a, b) => (a.roll.shade === oldRoll.shade ? 0 : 1) - (b.roll.shade === oldRoll.shade ? 0 : 1) ||
        a.roll.unitPrice - b.roll.unitPrice || a.roll.id.localeCompare(b.roll.id) || a.start - b.start)
    : sameShade(store, ctx, old, oldRoll, length, cut, kind);
  requireThat(pool.length,'substitution-short','该色批没有真实连续余段可以替代');
  if (wanted !== undefined) {
    const found = pool.find(item => {
      try { return Boolean(partnerFor(store, order, garment, old.part, item, wanted)); }
      catch { return false; }
    });
    requireThat(found,'substitution-pair','配对裁片无法接上任何可用替代段');
    return {candidate: found, partner: partnerFor(store, order, garment, old.part, found, wanted)};
  }
  // Prefer a run whose stripe continues a cut part. Colour alone is never
  // enough when the roll carries a stripe.
  const aligned = pool.find(item => Boolean(partnerFor(store, order, garment, old.part, item)));
  if (aligned) return {candidate: aligned, partner: partnerFor(store, order, garment, old.part, aligned)};
  requireThat(oldRoll.stripe === null && pool.every(item => item.roll.stripe === null),
    'substitution-stripe','替代段花位无法延续已切部位的条纹');
  return {candidate: pool[0], partner: null};
}

// The inventory desk can ask which un-cut parts still need a replacement and
// which real remnants exist, without handing out a cut right. Pieces offered
// as part of an already recorded metrage are excluded from new runs.
export function substitutionCandidates(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'stock','desk','manager');
  const d = object(raw,['order'],['garment','part']);
  const order = orderFor(store, ctx, d.order);
  const quote = acceptedQuote(store, order);
  const pieces = quotePieces(store, quote).filter(piece =>
    piece.state === 'reserved' && piece.replacedBy === null && !usablePiece(store, piece) &&
    (d.garment === undefined || piece.garment === number(d.garment,'衣件序号',1,quote.quantity)) &&
    (d.part === undefined || piece.part === key(d.part,'部件')));
  const items = pieces.map(piece => {
    const roll = store.get('rolls', piece.roll);
    const length = piece.end - piece.start;
    const cut = stripeWitnesses(store, order.id, piece.garment, piece.part);
    const kind = witnessKind(store, order.id, piece.part);
    const near = sameShade(store, ctx, piece, roll, length, cut, kind);
    const across = otherShade(store, ctx, piece, roll, length, cut, kind);
    return {piece: piece.id, part: piece.part, garment: piece.garment, length,
      roll: piece.roll, shade: roll.shade, stripe: roll.stripe,
      sameShade: near.map(v => ({roll: v.roll.id, start: v.start, phase: v.phase})),
      otherShade: across.map(v => ({roll: v.roll.id, start: v.start, phase: v.phase,
        shade: v.roll.shade, unitPrice: v.roll.unitPrice}))};
  });
  return {order: order.id, pieces: items};
}

export function proposeSubstitution(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'stock','desk','manager');
  const d = object(raw, ['id','order','garment','piece','length'],
    ['stripe','match','consent','priceDelta','reason','pair']);
  const order = orderFor(store, ctx, d.order);
  requireThat(['accepted','cutting','assembly','fitting','finishing','ready'].includes(order.state),
    'order-state','该订单已结束，不能申请换料');
  const quote = acceptedQuote(store, order);
  const garment = number(d.garment,'衣件序号',1,quote.quantity);
  const old = store.get('pieces', key(d.piece,'原裁片'));
  requireThat(old.quote === quote.id && old.garment === garment,
    'substitution-piece','原裁片不属于本单该衣件');
  requireThat(old.state === 'reserved' && old.replacedBy === null,
    'substitution-state','只有未落剪且未被替代的部件可以申请换料');
  requireThat(!usablePiece(store, old),
    'substitution-unneeded','原裁片仍可使用，无须替代');
  const oldRoll = store.get('rolls', old.roll);
  atLocation(ctx.actor, oldRoll.location);
  const length = number(d.length,'替代段长度毫米',1,5000);
  requireThat(length === old.end - old.start,
    'substitution-length','替代段须与受影响部件同长');
  // A replacement always carries the confirmed stripe position forward; the
  // field is kept so callers cannot silently ask for a fresh pattern.
  if (d.stripe !== undefined) choice(d.stripe,['carry'], '花位延续方式');
  const divergence = readDivergence(d);
  requireThat(!store.list('substitutions',order.id).some(row =>
    row.oldPiece === old.id && row.state === 'proposed'),
    'substitution-open','该裁片已有待办替代');

  const wanted = d.pair === undefined ? undefined : key(d.pair,'配对裁片');
  const {candidate, partner} = pickCandidate(store, ctx, order.id, garment, old, oldRoll,
    length, divergence, wanted);
  const newRoll: Roll = candidate.roll;
  const phase = newRoll.stripe ? candidate.phase : null;
  requireThat(newRoll.stripe === null || partner !== null,
    'substitution-stripe','替代段花位无法延续已切部位的条纹');
  const sameBatch = newRoll.shade === oldRoll.shade;
  if (sameBatch) {
    requireThat(!divergence.approved,'substitution-shade','同色批无须跨批同意',400);
  } else {
    requireThat(divergence.approved,'substitution-shade','不同色批须有顾客同意与搭配确认');
    requireThat(partner !== null,'substitution-pair','不同色批须由已切部位确认花位可以接上');
  }

  const substitutionId = key(d.id,'替代编号');
  const newId = substitutionId + ':' + old.part;
  requireThat(!store.find('pieces',newId),'substitution-piece','替代裁片编号已用');
  // Two replacements for one garment must not both be promised the same run.
  const taken=store.list('substitutions',order.id).filter(row=>row.state==='proposed'&&
    row.roll===newRoll.id && row.start<candidate.start+length && candidate.start<row.end);
  requireThat(!taken.length,'substitution-taken','该余段已被本单另一待办替代占用');
  const newPiece: Piece = {
    id: newId, quote: old.quote, garment, part: old.part,
    roll: newRoll.id, start: candidate.start, end: candidate.start + length,
    unitPrice: newRoll.unitPrice, state: 'held', cutAt: null,
    stripeRepeat: newRoll.stripe?.repeat ?? null, stripePhase: phase, replacedBy: null
  };
  const delta = pieceCost(newPiece) - pieceCost(old);
  // Different shades may carry a price difference, but only an agreed one that
  // matches the roll prices; the same batch must not smuggle in a hidden charge.
  if (divergence.approved) {
    requireThat(d.priceDelta !== undefined,'substitution-price','跨色批须明确价差');
    requireThat(number(d.priceDelta,'替代价差分',-100000000,100000000) === delta,
      'substitution-price','替代价差与按卷价计算不一致');
  }

  // The candidate is inserted live on the new roll straight away, so no other
  // order can claim it while the decision is pending. The old range is not
  // changed until confirmation.
  store.insert('pieces', newPiece, newRoll.id);
  const substitution: Substitution = {
    id: substitutionId, order: order.id, garment, part: old.part, oldPiece: old.id,
    roll: newRoll.id, start: newPiece.start, end: newPiece.end, unitPrice: newRoll.unitPrice,
    oldRoll: old.roll, oldStart: old.start, oldEnd: old.end, oldUnitPrice: old.unitPrice,
    sameShade: sameBatch, oldShade: oldRoll.shade, newShade: newRoll.shade,
    partner: partner?.id ?? null, stripeRepeat: newPiece.stripeRepeat, stripePhase: phase,
    match: divergence.approved ? 'garment-approved' : 'same-batch',
    consent: divergence.consent, priceDelta: divergence.approved ? delta : null,
    reason: d.reason === undefined ? null : text(d.reason,'替代原因'),
    state: 'proposed', proposedBy: ctx.actor.id, proposedAt: ctx.at,
    confirmedBy: null, confirmedAt: null, withdrawnBy: null, withdrawnAt: null, note: null
  };
  store.insert('substitutions', substitution, order.id);
  store.update('quotes', {...quote, pieces: [...quote.pieces, newId]});
  return {substitution, piece: newPiece,
    quote: {id: quote.id, material: quote.material, total: quote.total}};
}

// Re-check at confirmation that no other order has swallowed the candidate
// range since it was proposed. The first claim wins; the second is refused
// outright rather than both being allowed to cut.
function chosenRunFree(store: Ledger, at: number, roll: string, start: number, end: number,
                       fresh: string) {
  const row = store.get('rolls', roll);
  if (row.state !== 'available' || row.blocks.some(b => b.start < end && start < b.end)) return false;
  return store.list('pieces', roll).every(piece => {
    if (piece.id === fresh) return true;
    if (piece.state === 'released' || piece.replacedBy !== null) return true;
    const quote = store.get('quotes', piece.quote);
    if (piece.state === 'held' && !(quote.state === 'accepted' || quote.expires > at)) return true;
    return !(piece.start < end && start < piece.end);
  });
}

export function confirmSubstitution(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'desk','manager');
  const d = object(raw,['id'],['expectedPrice']);
  const substitution = store.get('substitutions', key(d.id,'替代'));
  const order = orderFor(store, ctx, substitution.order);
  requireThat(['accepted','cutting','assembly','fitting','finishing','ready'].includes(order.state),
    'order-state','该订单已结束，不能确认替代');
  const quote = acceptedQuote(store, order);
  requireThat(substitution.state === 'proposed', 'substitution-state','只有待办替代可以确认');
  const old = store.get('pieces', substitution.oldPiece);
  requireThat(old.state === 'reserved' && old.replacedBy === null,
    'substitution-state','原部件已落剪或已被替代');
  const fresh = store.get('pieces', substitution.id + ':' + substitution.part);
  requireThat(fresh.state === 'held' && usablePiece(store, fresh),
    'substitution-stock','替代段已被隔离、报疵或不再保留');
  requireThat(chosenRunFree(store, ctx.at, fresh.roll, substitution.start, substitution.end, fresh.id),
    'substitution-taken','替代段已被其他订单占用');
  requireThat(!store.list('substitutions',substitution.order).some(row =>
    row.id !== substitution.id && row.state === 'proposed' &&
    row.part === substitution.part && row.garment === substitution.garment),
    'substitution-conflict','同一部件有多个待办替代');

  const oldCost = pieceCost(old);
  const newCost = pieceCost(fresh);
  const delta = newCost - oldCost;
  if (substitution.priceDelta !== null) {
    requireThat(d.expectedPrice === undefined ||
      number(d.expectedPrice,'确认价差分',-100000000,100000000) === delta,
      'substitution-price','确认时价差与库房登记不一致');
  }
  const paid = store.list('transactions',substitution.order)
    .reduce((n,t)=>n+(t.kind==='payment'?t.amount:-t.amount),0);
  const material = quote.material + delta;
  const total = quote.total + delta;
  requireThat(paid <= total,'substitution-price','价差使其低于已收款额，需先办理退款');
  const adjustments = [...(quote.adjustments ?? []), {
    substitution: substitution.id, oldPiece: old.id, newPiece: fresh.id,
    oldCost, newCost, delta, at: ctx.at, by: ctx.actor.id
  }];
  const updated = store.update('quotes', {...quote, material, total,
    deposit: Math.ceil(total * store.get('patterns',quote.pattern).depositBps / 10000),
    adjustments});
  store.update('pieces', {...old, replacedBy: fresh.id, state: 'released'});
  store.update('pieces', {...fresh, state: 'reserved'});
  const row = store.update('substitutions', {...substitution, state: 'confirmed',
    confirmedBy: ctx.actor.id, confirmedAt: ctx.at,
    priceDelta: substitution.priceDelta === null ? delta : substitution.priceDelta});
  return {substitution: row, released: old.id, reserved: fresh.id,
    quote: {id: updated.id, material, total, deposit: updated.deposit, delta}};
}

export function withdrawSubstitution(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'stock','desk','manager');
  const d = object(raw,['id','reason']);
  const substitution = store.get('substitutions', key(d.id,'替代'));
  const order = orderFor(store, ctx, substitution.order);
  requireThat(['accepted','cutting','assembly','fitting','finishing','ready'].includes(order.state),
    'order-state','该订单已结束，不能撤回替代');
  requireThat(substitution.state === 'proposed','substitution-state','只有待办替代可以撤回');
  const fresh = store.get('pieces', substitution.id + ':' + substitution.part);
  requireThat(fresh.state === 'held','substitution-state','替代段已进入制作，不能撤回');
  const quote = store.get('quotes', order.quote!);
  store.remove('pieces', fresh.id);
  store.update('quotes', {...quote, pieces: quote.pieces.filter(id => id !== fresh.id)});
  const row = store.update('substitutions', {...substitution, state: 'withdrawn',
    withdrawnBy: ctx.actor.id, withdrawnAt: ctx.at,
    note: text(d.reason,'撤回原因')});
  return {substitution: row, released: fresh.id};
}

export function substitutionView(store: Ledger, order: string) {
  return store.list('substitutions',order)
    .sort((a,b)=>a.proposedAt-b.proposedAt||a.id.localeCompare(b.id));
}
