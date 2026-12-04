import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';

export const terms=Object.freeze({
  mode:'trusted-background',role:'gui-check',provider:'openai',model:'gpt-6.2-sol',
  purpose:'Check BG-01 in the synthetic MarkerForm',appSha256:'8af16ea0964811f907ba348d7cdfac5ea13f1c717c7a536ddb3ffbef5e25478e',
  maxTurns:1,maxInputs:3,maxImages:2,maxImageBytes:10*1024*1024,maxJPY:0,durationMs:300000,
  evidence:'supplemental',funding:'included-only'
});
const hash=value=>createHash('sha256').update(value).digest('hex');

// Instantiated only by the local development entry point. The normal workspace never imports it.
export function devTrustedService(c){
  c.db.exec("CREATE TABLE IF NOT EXISTS trusted_gui_setting(k INTEGER PRIMARY KEY CHECK(k=1),enabled INTEGER NOT NULL,generation TEXT NOT NULL);CREATE TABLE IF NOT EXISTS trusted_gui_audit(a TEXT,kind TEXT,at INTEGER,bytes INTEGER,digest TEXT)");
  const setting=()=>c.q('select enabled,generation from trusted_gui_setting where k=1');
  const set=on=>c.u('insert into trusted_gui_setting values(1,?,?) on conflict(k) do update set enabled=excluded.enabled,generation=excluded.generation',on,randomUUID());
  function contract(id){
    const j=c.q('select * from jobs where id=?',id),s=setting();
    assert.ok(s?.enabled===1,'Trusted mode disabled');
    assert.ok(j&&j.due>Date.now()&&j.body===JSON.stringify({...terms,generation:s.generation})&&j.approval===hash(id+j.body),'expired or revoked approval');
    assert.ok(!c.q("select 1 from sqlite_schema where name='r22_dialog_slot'"),'external processing protected');
    return j;
  }
  function check(id,a){
    const j=contract(id);
    assert.ok(j.state==='running'&&c.q("select 1 from slot s join attempts t on t.a=s.a where s.k=1 and t.j=? and t.a=? and t.state='sending'",id,a),'attempt inactive');
    return j;
  }
  const audit=(a,kind,bytes=0,digest=null)=>c.u('insert into trusted_gui_audit values(?,?,?,?,?)',a,kind,Date.now(),bytes,digest);
  return {
    enable(){if(!setting()?.enabled)set(1)},disable(){set(0)},enabled:()=>setting()?.enabled===1,
    approve(){return c.tx(()=>{
      const s=setting();assert.ok(s?.enabled,'Trusted mode disabled');
      const id=randomUUID(),body=JSON.stringify({...terms,generation:s.generation}),now=Date.now();
      c.u("insert into jobs(id,body,approval,approvedAt,approver,due,state) values(?,?,?,?,'local-dev-owner',?,'ready')",id,body,hash(id+body),now,now+terms.durationMs);
      return id;
    })},
    claim(id){return c.tx(()=>{
      const j=contract(id);assert.equal(j.state,'ready');assert.ok(!c.q('select a from slot')&&!c.q("select 1 from jobs where state in ('running','approved')"),'execution slot occupied');
      const a=randomUUID();c.u("insert into attempts(a,j,p,state) values(?,?,?,'sending')",a,id,j.approval);
      c.u('insert into slot values(1,?)',a);c.u("update jobs set state='running' where id=?",id);return a;
    })},
    check,audit,
    intent(id,a,kind){return c.tx(()=>{
      check(id,a);const limits={turn:1,mark:1,observe:2};assert.ok(Object.hasOwn(limits,kind));
      const event=kind+'-intent';assert.ok(c.q('select count(*) as n from trusted_gui_audit where a=? and kind=?',a,event).n<limits[kind],'approved budget exhausted');
      audit(a,event);
    })},
    finish(id,a,{confirmed,passed=false}){return c.tx(()=>{
      assert.ok(c.q("select 1 from slot s join attempts t on t.a=s.a where t.j=? and t.a=? and t.state='sending'",id,a));
      c.u('update attempts set state=? where a=?',confirmed?'closed':'unknown',a);
      c.u('update jobs set state=? where id=?',confirmed&&passed?'completed':'held',id);
      if(confirmed)c.u('delete from slot where a=?',a);
    })}
  };
}
