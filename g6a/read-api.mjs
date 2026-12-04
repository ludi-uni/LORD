import {KIND} from './approval.mjs';
import {validRecordId} from './read-model.mjs';
import {explicitId} from './request-identity.mjs';

export function registerReadApi(app,model) {
  const integer=(v,min,max)=>typeof v==='string'&&/^(0|[1-9]\d{0,8})$/.test(v)&&Number(v)>=min&&Number(v)<=max;
  function respond(c,resource,opts) {
    const value=model.read(resource,opts);
    if (!value) return c.json({error:'not-found'},404);
    return c.json(value);
  }
  for (const [path,resource] of [['/api/requests','requests'],['/api/attention','attention']]) {
    app.get(path,c=>{
      const {offset='0',limit='50',archived='0',view}=c.req.query();
      if(!integer(offset,0,999999999)||!integer(limit,1,100)||!['0','1'].includes(archived)||resource==='attention'&&view!==undefined&&!['decisions','deliveries','errors','held','other'].includes(view)) return c.json({error:'invalid-page'},400);
      return respond(c,resource,{offset:Number(offset),limit:Number(limit),archived:archived==='1',...(resource==='attention'&&view!==undefined?{view}:{})});
    });
  }
  app.post('/api/requests/search',async c=>{
    const b=await c.req.json(),keys=Object.keys(b??{}).sort().join(',');
    const valid=b&&typeof b==='object'&&!Array.isArray(b)&&keys==='archived,identity,limit,offset,query'&&
      typeof b.query==='string'&&Array.from(b.query).length<=120&&
      ['', 'explicit','derived','single'].includes(b.identity)&&typeof b.archived==='boolean'&&
      Number.isInteger(b.limit)&&b.limit>=1&&b.limit<=100&&
      Number.isInteger(b.offset)&&b.offset>=0&&b.offset<=999999999;
    if(!valid)return c.json({error:'invalid-request-search'},400);
    return respond(c,'requests-search',b);
  });
  app.get('/api/request-for-dialog/:id',c=>{
    const id=c.req.param('id');
    return validRecordId(id)?respond(c,'resolve-dialog',{id}):c.json({error:'invalid-dialog-id'},400);
  });
  app.get('/api/requests/:id',c=>{
    const id=c.req.param('id');
    if(!explicitId(id)&&!/^(derived|single)-[a-f0-9]{64}$/.test(id)) return c.json({error:'invalid-request-id'},400);
    return respond(c,'detail',{id});
  });
  app.get('/api/approvals/:kind/:id',c=>{
    const {kind,id}=c.req.param();
    if(!Object.values(KIND).includes(kind)||!validRecordId(id)) return c.json({error:'invalid-approval-target'},400);
    return respond(c,'approval',{kind,id});
  });
  app.get('/api/system',c=>respond(c,'system'));
  const tokenOk=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
  app.get('/api/changes',c=>{
    const token=c.req.query('since');
    return tokenOk(token)?respond(c,'changes',{token}):c.json({error:'invalid-resume'},400);
  });
  if(model.write) {
    const written=(c,resource,opts)=>{
      const result=model.write(resource,opts);
      return result?c.json(result):c.json({error:'not-found-or-unavailable'},404);
    };
    app.post('/api/requests/manage',async c=>{
      const b=await c.req.json(),keys=Object.keys(b??{}).sort().join(',');
      const valid=b?.action==='rename'?keys==='action,id,title'&&explicitId(b.id):['archive','restore'].includes(b?.action)&&keys==='action,id'&&explicitId(b.id);
      if(!valid)return c.json({error:'invalid-request-management'},400);
      return written(c,'manage-request',b);
    });
    app.post('/api/usage/resume',async c=>{
      const b=await c.req.json();
      if(!b||Object.keys(b).length!==1||!tokenOk(b.token)) return c.json({error:'invalid-resume'},400);
      return written(c,'resume',{token:b.token});
    });
    app.post('/api/deliveries/:id/access',async c=>{
      const id=c.req.param('id'),b=await c.req.json();
      if(!b||Object.keys(b).length!==2||!validRecordId(id)||!['viewed','confirmed'].includes(b.action)||typeof b.digest!=='string'||!/^([a-f0-9]{64})$/.test(b.digest))
        return c.json({error:'invalid-access'},400);
      return written(c,'delivery-access',{id,digest:b.digest,action:b.action});
    });
  }
}
