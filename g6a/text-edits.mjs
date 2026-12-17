export class TextEditError extends Error {
  constructor(code,message){super(message);this.code=code;}
}

const fail=(code,message)=>{throw new TextEditError(code,message);};
const textOk=value=>typeof value==='string'&&!value.includes('\0')&&value.isWellFormed();
const only=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Reflect.ownKeys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));

export function applyTextEdits(content,edits){
  if(!textOk(content))fail('invalid-text','テキストを確認してください。');
  if(!Array.isArray(edits)||edits.length<1||edits.length>32)fail('invalid-edits','編集内容を確認してください。');
  if(edits.length===1&&only(edits[0],['append'])){
    const {append}=edits[0];
    if(!textOk(append))fail('invalid-text','テキストを確認してください。');
    if(!append)fail('invalid-edit','編集項目を確認してください。');
    return content+append;
  }
  if(edits.some(edit=>only(edit,['append'])))fail('invalid-edits','編集内容を確認してください。');
  const found=edits.map(edit=>{
    if(!only(edit,['old','new']))fail('invalid-edit','編集項目を確認してください。');
    const {old,new:replacement}=edit;
    if(!textOk(old)||!textOk(replacement))fail('invalid-text','テキストを確認してください。');
    if(!old)fail('invalid-edit','編集項目を確認してください。');
    if(old===replacement)fail('unchanged','変更内容を確認してください。');
    const at=content.indexOf(old);
    if(at<0)fail('not-found','置換箇所が見つかりません。');
    if(content.indexOf(old,at+1)>=0)fail('ambiguous','置換箇所を特定できません。');
    return {at,old,replacement};
  }).sort((a,b)=>a.at-b.at);
  for(let i=1;i<found.length;i++)if(found[i].at<found[i-1].at+found[i-1].old.length)fail('overlap','編集箇所が重なっています。');
  const result=found.reverse().reduce((value,{at,old,replacement})=>value.slice(0,at)+replacement+value.slice(at+old.length),content);
  if(result===content)fail('unchanged','変更内容を確認してください。');
  return result;
}
