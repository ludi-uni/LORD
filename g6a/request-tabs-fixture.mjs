// Local-only data for request-tab and event-stream checks. It never opens a listener.
import {randomUUID} from 'node:crypto';
import {fixture} from './m1a-fixture.mjs';
import {migrateM2,observeStage} from './m2-records.mjs';

export function createRequestTabsFixture() {
  const f=fixture(),activePlan='test-plan-A',syntheticPlan='test-plan-B';
  migrateM2(f.db);
  f.job(activePlan,'held');
  f.job(syntheticPlan,'held');
  f.active(activePlan);
  f.event(activePlan,'integration',{fixture:'initial-active'});
  f.event(syntheticPlan,'integration',{fixture:'initial-synthetic'});
  const observations={db:f.db,q:(sql,...values)=>f.db.prepare(sql).get(...values),u:(sql,...values)=>f.db.prepare(sql).run(...values)};
  const activeRequest=f.model.read('requests').requests.find(request=>request.currentPlanId===activePlan);
  const id=activeRequest.id;
  const addSyntheticPlan=data=>{
    if(!data?.request||data.request.id!==id)return data;
    const active=data.request.plans.find(plan=>plan.id===activePlan);
    if(!active)return data;
    const synthetic={...active,id:syntheticPlan,records:[],runs:[],deliveries:[],observations:[],executionBoundary:null,progress:{last:null,livenessConfirmed:false}};
    return {...data,request:{...data.request,planCount:2,plans:[...data.request.plans,synthetic]}};
  };
  const core={
    readModel:{read(resource,options){
      const value=f.model.read(resource,options);
      if(resource==='detail')return addSyntheticPlan(value);
      if(resource==='requests'&&value)return {...value,requests:value.requests.map(request=>request.id===id?{...request,planCount:2}:request)};
      return value;
    }},
    uiCapabilities:()=>({normalDialog:true,publicTrial:true,dialogLifecycle:false,dialogCanCreate:false,consultationUnqualified:true}),
    dialogs:{list:()=>[]},
    state(){return {fixture:'request-tabs',activePlan,eventWatermark:f.db.prepare('select coalesce(max(seq),0) n from events').get().n};}
  };
  function advanceProgress(){
    f.event(activePlan,'integration',{fixture:'progress-'+randomUUID()});
    observeStage(observations,activePlan,'planning:started','request-tabs-progress-'+randomUUID());
  }
  return {core,id,activePlan,syntheticPlan,fixture:f,advanceProgress,close:()=>f.close()};
}
