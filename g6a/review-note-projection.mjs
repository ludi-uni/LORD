const bytes=value=>Buffer.byteLength(JSON.stringify(value),'utf8');

function sameDetail(left,right,fields){
  return fields.every(field=>Object.hasOwn(left,field)===Object.hasOwn(right,field)&&
    (!Object.hasOwn(left,field)||left[field]===right[field]));
}

function rowFor(id,row,fields){
  const result={id,status:row.status};
  for(const field of fields)if(Object.hasOwn(row,field))result[field]=row[field];
  return result;
}

function groupedRows(rows,fields){
  const groups=[];
  for(const row of rows){
    let group=groups.find(candidate=>candidate.row.status===row.status&&
      sameDetail(candidate.row,row,fields));
    if(!group){group={row,ids:[]};groups.push(group);}
    group.ids.push(row.id);
  }
  const result=[];
  for(const group of groups){
    const singles=group.ids.map(id=>rowFor(id,group.row,fields));
    const grouped={ids:group.ids,status:group.row.status};
    for(const field of fields)if(Object.hasOwn(group.row,field))grouped[field]=group.row[field];
    if(group.ids.length>1&&bytes(grouped)<bytes(singles))result.push(grouped);
    else result.push(...singles);
  }
  return result;
}

// Omitted no-note pending conditions are restored as pending from the
// registered ID list; every supplied reviewer state remains explicit.
export function compactProgress(ids,progress){
  const rows=[];
  for(const id of ids){
    const row=progress.get(id);
    if(!row||(row.status==='pending'&&!Object.hasOwn(row,'note')))continue;
    rows.push({id,status:row.status,...(Object.hasOwn(row,'note')?{note:row.note}:{})});
  }
  return {progress:groupedRows(rows,['note'])};
}

export function compactUnresolved(rows){
  return groupedRows(rows,['cause','finding']);
}
