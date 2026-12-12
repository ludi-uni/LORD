import {assignmentChanged} from '../route-assignment.mjs';

// Compare against the original edit snapshot. A catalog refresh must not silently
// rebase a pending edit onto another tab's routing or permissions.
export function reviewRouting(project,edit,permitted){
  if(!edit)return null;
  const byId=new Map(permitted.map(connection=>[connection.id,connection]));
  function models(routes,values){
    return Object.fromEntries(Object.entries(routes).map(([role,id])=>
      [role,values?.[role]??byId.get(id)?.defaultModel??null]));
  }
  const previous=edit.previous;
  const outdated=assignmentChanged(previous.roles,previous.roleModels??{},project.roles,project.roleModels??{})||
    JSON.stringify(previous.allowed)!==JSON.stringify(project.allowed);
  const roleModels=models(edit.routes,edit.values);
  const oldModels=models(previous.roles,previous.roleModels);
  const changes=[...new Set([...Object.keys(previous.roles),...Object.keys(edit.routes)])]
    .filter(role=>previous.roles[role]!==edit.routes[role]||oldModels[role]!==roleModels[role]);
  const blocked=[],unavailable=[];
  for(const [role,id] of Object.entries(edit.routes)){
    const connection=byId.get(id);
    if(!connection)blocked.push(role);
    else if(roleModels[role]!==null&&!connection.models?.includes(roleModels[role]))unavailable.push(role);
  }
  const removed=previous.allowed.filter(id=>!byId.has(id));
  const allowed=[...new Set([...previous.allowed.filter(id=>byId.has(id)),...Object.values(edit.routes)])];
  const canSave=!outdated&&!blocked.length&&!unavailable.length&&(changes.length>0||removed.length>0);
  return {roleModels,oldModels,allowed,removed,changes,blocked,unavailable,outdated,canSave};
}
