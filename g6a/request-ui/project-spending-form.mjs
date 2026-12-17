export function spendingChoices(project,connections){
  const allowed=new Set(project.allowed??[]);
  return Object.entries(project.roles??{}).flatMap(([role,current])=>(connections??[]).filter(connection=>
    connection.id!==current&&allowed.has(connection.id)&&connection.canCheckFunding===true&&connection.classifications?.includes(project.classification))
    .flatMap(connection=>(connection.models?.length?connection.models:[connection.defaultModel??null]).map(model=>({role,connection:connection.id,model}))));
}

export function spendingRequest(draft,project,connections){
  const strict=draft?.fundingMode==='included-only';
  if(!project.normalPermissionId){
    if(strict)throw Error('利用枠のみに制限するには通常実行を有効にしてください。');
    return {};
  }
  if(!strict)return {fundingMode:'registered'};
  const result={fundingMode:'included-only'};
  if(draft.alternative){
    const chosen=spendingChoices(project,connections).find(item=>sameChoice(item,draft.alternative));
    if(!chosen)throw Error('代替候補が変わりました。利用条件を確認して選び直してください。');
    result.alternative=chosen;
  }
  return result;
}

export const sameChoice=(a,b)=>!!a&&!!b&&a.role===b.role&&a.connection===b.connection&&a.model===b.model;
