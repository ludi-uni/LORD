// The text shown when a goal request stops on criteria that could not be verified.
// Returns null unless unverifiable and unmet criteria are both present.
const shownLimit=3,causeLimit=80;

function causeSummary(cause){
  if(typeof cause!=='string')return '';
  // A reviewer wrote this. Control and direction characters could disturb the
  // text around it, and the sentence already ends after the closing bracket.
  const characters=Array.from(cause.replace(/[\s\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim().replace(/[。\s]+$/u,''));
  return characters.length>causeLimit?characters.slice(0,causeLimit).join('')+'…':characters.join('');
}

function criterionLabel({id,cause}){
  const summary=causeSummary(cause);
  return summary?id+'（'+summary+'）':String(id);
}

export function unverifiableStopText(criteria,{cleanupRequested=false}={}){
  const unverifiable=criteria.filter(item=>item.status==='unverifiable');
  if(!unverifiable.length||!criteria.some(item=>item.status==='unmet'))return null;
  const rest=unverifiable.length-shownLimit;
  const list=unverifiable.slice(0,shownLimit).map(criterionLabel).join('、')+(rest>0?'、ほか'+rest+'件':'');
  return '確認できない条件があるため、この依頼は停止しました。'+
    '確認できなかった条件：'+list+'。'+
    '原因を確認し、条件や依頼本文を見直して新しい依頼を作成してください。'+
    (cleanupRequested===true?'整理を続ける場合は、新しいゴール依頼で「整理状況・Git状態を確認」を選んでください。':'');
}
