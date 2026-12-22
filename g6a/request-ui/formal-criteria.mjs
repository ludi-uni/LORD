// One formal criterion per line: ID, optional scope and prerequisites, text.
// Example: C2 [保留] 本番で確認する / C3 [前提 C1] 基準値に合わせて修正する
const scopes=new Map([['対象','target'],['保留','held'],['対象外','excluded']]);
export const formalScopeLabels={target:'今回の対象',held:'保留',excluded:'対象外'};

export function formalCriteriaInput(text){
  if(typeof text!=='string')return {};
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean),ids=new Set(),items=[];
  if(!lines.length||lines.length>12)return {error:'正式な完了条件を1〜12行で入力してください。'};
  for(const [index,line] of lines.entries()){
    const match=/^([A-Za-z][A-Za-z0-9_-]{0,39})((?:\s*\[[^\]]*\])*)\s+(\S.*)$/.exec(line);
    if(!match)return {error:`${index+1}行目は「C1 達成内容」の形で入力してください。`};
    const [,id,tags,description]=match;
    if(ids.has(id.toLowerCase()))return {error:`条件ID ${id} が重複しています。`};
    if(new TextEncoder().encode(description).length>800)return {error:`条件 ${id} の本文を800バイト以内にしてください。`};
    ids.add(id.toLowerCase());
    const item={id,description};
    for(const [,raw] of tags.matchAll(/\[([^\]]*)\]/g)){
      const tag=raw.trim(),before=/^前提\s+(.+)$/.exec(tag);
      if(scopes.has(tag)&&!item.disposition)item.disposition=scopes.get(tag);
      else if(before&&!item.dependsOn)item.dependsOn=before[1].split(/[\s,、]+/).filter(Boolean);
      else return {error:`条件 ${id} の [${tag}] を確認してください。使えるのは [保留]、[対象外]、[前提 C1] です。`};
    }
    items.push(item);
  }
  return {items};
}

export function formalCriteriaText(items){
  const tags={held:' [保留]',excluded:' [対象外]'};
  return items.map(({id,description,disposition,dependsOn})=>id+(tags[disposition]??'')+
    (dependsOn?.length?` [前提 ${dependsOn.join(' ')}]`:'')+' '+description.replace(/\s+/g,' ')).join('\n');
}
