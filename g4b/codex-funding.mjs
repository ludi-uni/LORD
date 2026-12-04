// Codex uses the subscription allowance first. LORD does not purchase credits.
export const fundingLabels=Object.freeze({'included-only':'利用枠のみ','existing-credits':'既存クレジットだけ','paid':'追加課金あり'});
export const includedOnly='included-only';
export const hasUsableCredits=(limits,mode)=>mode==='existing-credits'&&limits?.credits?.unlimited===false&&limits.credits.hasCredits===true;
export function creditBlock(limits,mode){
  const c=limits?.credits;
  if(mode==='included-only')return c?.unlimited===true||c?.hasCredits===true?'credits-present':null;
  if(mode==='existing-credits')return c?.unlimited===false&&typeof c.hasCredits==='boolean'?null:'credits-unconfirmed';
  return 'paid-limit-unavailable';
}
