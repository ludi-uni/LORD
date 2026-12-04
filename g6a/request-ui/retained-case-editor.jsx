import React from 'react';

export function retainedExamples(proposal){
  const examples=new Map();
  for(const criterion of Array.isArray(proposal?.criteria)?proposal.criteria:[]){
    const legacyMessage=typeof criterion?.requirement==='string'?criterion.requirement.match(/メッセージに\s*([^\s。]+)\s*が含まれること/)?.[1]:null;
    for(const stored of Array.isArray(criterion?.cases)?criterion.cases:[]){
      const row=stored?.reject&&!stored.messageIncludes&&legacyMessage?{...stored,messageIncludes:legacyMessage}:stored;
      if(typeof row?.input!=='string')continue;
      const previous=examples.get(row.input);
      examples.set(row.input,previous?{...previous,rows:[...previous.rows,row],selected:row.retainInTest===true||previous.selected}:{input:row.input,row,rows:[row],selected:row.retainInTest===true});
    }
  }
  return [...examples.values()];
}

function ExpectedResult({row}){
  return row.reject
    ? (row.messageIncludes?`「${row.messageIncludes}」を含む例外`:'例外')
    : <code>{row.expectedJSON}</code>;
}

export function RetainedExamplesSummary({examples}){
  const selected=(Array.isArray(examples)?examples:[]).filter(example=>example.selected);
  return <details><summary>この仕様で選んだ例（{selected.length}件）</summary>{selected.length?<ul>{selected.map(({input,rows})=><li key={input}><code>{JSON.stringify(input)}</code>{rows.length>1&&`（同じ入力の例 ${rows.length}件）`}<ul>{rows.map((row,index)=><li key={index}>{row.reject?(row.messageIncludes?`「${row.messageIncludes}」を含む例外`:'例外'):<code>{row.expectedJSON}</code>}</li>)}</ul></li>)}</ul>:<p>この仕様で選択した例はありません。</p>}</details>;
}

export function RetainedCaseEditor({proposal,onChange}){
  if(!Array.isArray(proposal.criteria))return null;
  const examples=retainedExamples(proposal);
  if(!examples.length)return null;
  function select(input,selected){
    const criteria=proposal.criteria.map(criterion=>Array.isArray(criterion?.cases)
      ? {...criterion,cases:criterion.cases.map(row=>row?.input===input?{...row,retainInTest:selected}:row)}
      : criterion);
    onChange({...proposal,criteria});
  }
  const selected=examples.filter(example=>example.selected),isRevision=['existing','delivered'].includes(proposal.target),revisionMode=proposal.retainedRevision==='revise'?'revise':'preserve';
  return <fieldset><legend>納品テストに残す例</legend>
    <p>選択中 {selected.length} 件。選んだ例は納品される <code>test/main.test.mjs</code> で実行します。独立検収ではすべての例を確認します。</p>
    {isRevision&&<p className="muted">{revisionMode==='revise'?'この改修では、納品テストに残す例を見直します。':'この改修では、既存の納品テスト例を保持します。'}</p>}
    <RetainedExamplesSummary examples={examples}/>
    {examples.map(({input,row,rows,selected})=>{return <label key={input} className="check">
      <input type="checkbox" checked={selected} onChange={e=>select(input,e.target.checked)}/>
      {rows.length>1
        ? <span><code>{JSON.stringify(input)}</code>（同じ入力の例 {rows.length}件）<span role="list">{rows.map((expected,index)=><span key={index} role="listitem" style={{display:'block'}}><ExpectedResult row={expected}/></span>)}</span></span>
        : <span><code>{JSON.stringify(input)}</code> → <ExpectedResult row={row}/></span>}
    </label>})}
  </fieldset>;
}
