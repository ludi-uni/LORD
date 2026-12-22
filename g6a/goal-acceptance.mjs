// Optional host policy for a single, pre-registered four-stage project goal.
// The browser and model supply neither commands nor the baseline or test oracle.
import {canonicalDigest} from './runner-profile.mjs';
import {inspectionById,isQualityInspection,isCalibratedInspection,functionInspection,qualityParser} from './inspection-checks.mjs';
import {GOAL_DESCRIPTION_BYTES} from './goal-loop.mjs';
import {goalReadMode} from './goal-read-mode.mjs';
import {loadOracle} from './acceptance-plan.mjs';
import {verifyChecks,checkedEvidence} from './acceptance-run.mjs';
import {inspectionCalibration} from './inspection-calibration.mjs';
import {repairComparison,reviewEvidence} from './goal-review-evidence.mjs';
import {repairHandoff} from './goal-repair-review.mjs';
import {checkRepairScope} from './repair-scope.mjs';
import {validBlockEdits} from './repair-blocks.mjs';
import {manifest,changeset,verifyManifest,sha256} from './tree-store-v2.mjs';
import {GoalLoopError} from './goal-loop.mjs';
import {TrustedProjectFileError} from './trusted-project-files.mjs';

const requireCheck=(ok,message)=>{
  if(!ok)throw new GoalLoopError('acceptance-boundary',message);
};
const matching=(a,b)=>canonicalDigest(a)===canonicalDigest(b);
const changed='検収対象のファイルが変更されました。対象と基点を確認して依頼を作り直してください。';

export function goalAcceptance({projectId,folderBinding,task,baseline,checks,store,profiles,runner,oracleStore,promptStyle,editMode,contextMode,testDesign,finalReadPolicy,expectations,requiredChanges,repairReview,findingChecks}){
  const reading=goalReadMode(contextMode);
  requireCheck(repairReview===undefined||['previous-v1','previous-v2','previous-v3','previous-v4','previous-v5','previous-v6','previous-v7'].includes(repairReview),'修正直前からの差分の共有設定を確認してください。');
  requireCheck(promptStyle===undefined||promptStyle==='scoped-v1','工程別の指示形式を確認してください。');
  requireCheck(editMode===undefined||editMode==='diff-v1','既存ファイルの編集形式を確認してください。');
  requireCheck(contextMode===undefined||editMode==='diff-v1'&&
    (contextMode==='focused-v1'||reading.windowed&&promptStyle==='scoped-v1'),
    'ファイルの送信形式と差分編集の設定を確認してください。');
  // Only paired worker reads prove the actual range handed to the recipient.
  requireCheck(finalReadPolicy===undefined||
    finalReadPolicy==='all-after-write-v1'&&reading.pairWorkerPages,
    '最終書き込み後の読了確認には、実装担当の連続読取に対応した差分編集が必要です。');
  requireCheck(!reading.progressWorkerReads||finalReadPolicy==='all-after-write-v1',
    '読了状況を送る一括読取には、最終書き込み後の全件読了を登録してください。');
  const base=verifyManifest(baseline,store.limits);
  const paths=base.files.map(file=>file.path);
  requireCheck(paths.length>0&&paths.length<=32&&base.files.every(f=>f.mode==='100644'),'検収対象を確認してください。');
  requireCheck(requiredChanges===undefined||finalReadPolicy==='all-after-write-v1'&&
    Array.isArray(requiredChanges)&&requiredChanges.length>0&&requiredChanges.length<=paths.length&&
    new Set(requiredChanges).size===requiredChanges.length&&Array.from(requiredChanges).every(p=>paths.includes(p)),
    '変更必須のファイルは承認対象から重複なく選び、最終書き込み後の全件読了を登録してください。');
  const requiredPaths=requiredChanges&&paths.filter(p=>requiredChanges.includes(p));
  const requireDelta=diff=>!requiredPaths||requiredPaths.every(p=>diff.changes.some(c=>c.path===p&&c.before.sha256!==c.after.sha256));
  const scope=paths.map(path=>({path,ops:['edit']}));
  requireCheck(checks.length>0&&checks.length<=12&&new Set(checks.map(c=>c.id)).size===checks.length,
    '検収条件を確認してください。');
  const rules=structuredClone(checks);
  const functionChecks=rules.filter(rule=>rule.functionTarget).map(({id,functionTarget:{moduleFile,exportName,count}})=>
    ({id,moduleFile,exportName,count}));
  const qualityGroups=rules.filter(rule=>rule.qualitySteps).map(({id,qualitySteps,qualityTarget})=>{
    const {moduleFile,testFile,name,parameters}=qualityTarget;
    return {id,steps:qualitySteps.map(({id,label})=>({id,label})),target:{moduleFile,testFile,name,parameters}};
  });
  for(const rule of rules){
    const inspection=inspectionById(rule.id,qualityGroups,functionChecks);
    requireCheck(isCalibratedInspection(inspection)===!!rule.calibrationCases&&
      (!rule.qualitySteps||inspection?.parser===qualityParser),'独立検査の事前校正を確認してください。');
    requireCheck(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(rule.id)&&typeof rule.description==='string'&&
      !!rule.description.trim()&&Buffer.byteLength(rule.description)<=GOAL_DESCRIPTION_BYTES&&
      rule.protection.length===0&&matching(rule.inputs,paths),'検収方法を確認してください。');
    const profile=profiles.resolve(rule.profile);
    if(rule.oracleKind==='tests'&&rule.phase==='test'){
      requireCheck(inspection&&rule.method==='cli'&&rule.requirementKind==='bug'&&
        profile.commands.test?.parser===inspection.parser&&
        (inspection.parser!==qualityParser||matching(profile.commands.test.inspectionSteps,inspection.steps))&&
        loadOracle(rule,oracleStore).expected===canonicalDigest({result:'pass',counts:inspection.counts([])}),
        '登録済みの独立検査を確認してください。');
    }else requireCheck(!isCalibratedInspection(inspection)&&rule.oracleKind==='stdout'&&rule.phase==='static-check','検収方法を確認してください。');
  }
  // Test design affects the approved instructions, never the independent oracle.
  requireCheck(testDesign===undefined||testDesign==='argument-roles-v1'&&promptStyle==='scoped-v1'&&
    rules.some(rule=>rule.calibrationCases&&!rule.functionTarget),'テスト設計と独立検査の登録を確認してください。');
  // Optional: this is review evidence, not a grant of file-write access.
  // Pin the exact old line (including indentation) and the registered scope ID.
  let findingPolicy;
  if(findingChecks!==undefined){
    const shape=(value,names)=>value&&Object.getPrototypeOf(value)===Object.prototype&&
      Object.keys(value).sort().join(',')===names;
    const entries=findingChecks?.wholeLines,exclusive=findingChecks?.repairScope;
    const split=findingChecks?.referenceMode==='split-v1';
    const line=t=>typeof t==='string'&&t.trim()&&t.isWellFormed()&&!/[\r\n\0\u2028\u2029]/.test(t)&&Buffer.byteLength(t)<=1024;
    requireCheck(['previous-v6','previous-v7'].includes(repairReview)&&
      shape(findingChecks,split?'referenceMode,repairScope,scopeId,wholeLines':
        exclusive===undefined?'scopeId,wholeLines':'repairScope,scopeId,wholeLines')&&
      (!split||exclusive!==undefined)&&
      rules.some(c=>c.id===findingChecks.scopeId&&!c.calibrationCases)&&
      Array.isArray(entries)&&entries.length<=32&&Array.from(entries).every(t=>
        shape(t,'before,path')&&paths.includes(t.path)&&line(t.before))&&
      new Set(entries.map(e=>JSON.stringify([e.path,e.before]))).size===entries.length,
      '指摘の照合条件と、変更を許可する行の原文を確認してください。');
    // A prior finding policy is only a partial list. Exhaustive coverage must
    // be explicitly approved, with no overlapping grants on a test file.
    if(exclusive!==undefined){
      const distinct=(list,valid)=>Array.isArray(list)&&list.length<=paths.length&&
        Array.from(list).every(valid)&&new Set(list.map(t=>t.path)).size===list.length;
      const edits=exclusive?.blockEdits;
      requireCheck(shape(exclusive,edits===undefined?'appendedTestTitles,removeLeadingComments':
        'appendedTestTitles,blockEdits,removeLeadingComments')&&
        distinct(exclusive.removeLeadingComments,t=>shape(t,'firstLine,path')&&paths.includes(t.path)&&
          line(t.firstLine)&&t.firstLine.startsWith('/*')&&t.firstLine.slice(2).trim()&&!t.firstLine.includes('*/'))&&
        distinct(exclusive.appendedTestTitles,t=>shape(t,'count,path')&&Number.isSafeInteger(t.count)&&t.count>0&&
          qualityGroups.some(g=>g.target.testFile===t.path)&&!entries.some(e=>e.path===t.path)&&
          !exclusive.removeLeadingComments.some(e=>e.path===t.path))&&
        (edits===undefined||validBlockEdits(edits,paths,entries,exclusive.appendedTestTitles)),
        '修正範囲の登録と対象ファイルを確認してください。');
    }
    findingPolicy=structuredClone(findingChecks);
  }
  const plan={checks:rules,digest:canonicalDigest({baseline:base.digest,checks:rules,
    ...(findingPolicy?{findingChecks:findingPolicy}:{}),
    ...(requiredPaths?{requiredChanges:requiredPaths}:{}),
    ...(rules.some(rule=>rule.calibrationCases)?{scope:{projectId,folderBinding,task}}:{})})};
  const calibration=inspectionCalibration({plan,baseline:base,store,profiles,runner,oracleStore});
  requireCheck(!expectations||calibration&&finalReadPolicy==='all-after-write-v1',
    '期待値の事前確認には校正する検査と最終書き込み後の全件読了を登録してください。');
  // v2 approvals explicitly cover the pre-review checks and reviewer disclosure.
  // Old receipts remain readable, but a v1 draft cannot start under these rules.
  const policy={version:2,baselineDigest:base.digest,planDigest:plan.digest,paths,
    ...(calibration?{calibrationRequired:true}:{}),
    ...(qualityGroups.length?{qualityGroups}:{}),
    ...(functionChecks.length?{functionChecks}:{}),
    ...(promptStyle?{promptStyle}:{}),
    ...(editMode?{editMode}:{}),
    ...(contextMode?{contextMode}:{}),
    ...(testDesign?{testDesign}:{}),
    ...(finalReadPolicy?{finalReadPolicy}:{}),
    ...(repairReview?{repairReview}:{}),
    ...(findingPolicy?{findingChecks:findingPolicy}:{}),
    ...(requiredPaths?{requiredChanges:requiredPaths}:{}),
    ...(expectations?{expectationCheck:'reference-v1',expectationDigest:expectations.digest}:{}),
    checks:rules.map(({id,description})=>({id,description}))};

  // Only disclose the failure class. Never relay runner output, expected bytes
  // or filenames from a private test to the next model invocation.
  function stdoutMismatches(proof){
    return proof.rows.filter(row=>{
      const sample=row.samples[0];
      return !row.pass&&row.category==='implementation'&&sample?.status==='observed'&&
        sample.runner?.execution.state==='normal-exit'&&sample.runner.verdict.pass&&
        rules.some(rule=>rule.id===row.id&&rule.oracleKind==='stdout'&&rule.disclosure!=='hidden');
    }).map(row=>row.id);
  }

  function capture(files,save=false){
    return manifest(paths.map(path=>{
      const read=files.read(path),bytes=Buffer.from(read.content,'utf8');
      requireCheck(read.path===path&&read.digest===sha256(bytes),changed);
      return {path,mode:'100644',size:bytes.length,sha256:save?store.put(bytes):read.digest};
    }),store.limits);
  }
  function prepare(spec,files){
    requireCheck(spec.projectId===projectId&&spec.folder?.bindingId===folderBinding&&spec.task===task&&
      spec.goalMode&&spec.stageAccess?.worker==='edit'&&spec.stageAccess?.reviewer==='read'&&
      spec.stageAccess?.planner==='none'&&spec.stageAccess?.instructor==='none'&&
      !spec.cleanupSelection&&!spec.stageFileActions,'登録済みの検収対象・依頼・権限を確認してください。');
    requireCheck(capture(files).digest===base.digest,changed);
    return structuredClone(policy);
  }
  function assertPolicy(spec){
    requireCheck(matching(spec.acceptance,policy)&&spec.projectId===projectId&&
      spec.folder.bindingId===folderBinding&&spec.task===task,'承認された検収条件と現在の登録が一致しません。');
  }
  function begin(spec){
    assertPolicy(spec);
    // Advance a run's expected version only on its own successful writes.
    const versions=new Map(base.files.map(f=>[f.path,f.sha256]));
    let drift=false;
    const deny=()=>{throw new TrustedProjectFileError('登録した既存ファイルの読み取り・更新のみ許可されています。');};
    function validate(){
      requireCheck(!drift,changed);
    }
    function restrict(files){
      function read(path){
        if(!versions.has(path))return deny();
        const result=files.read(path);
        if(versions.get(path)!==result.digest)drift=true;
        validate();
        return result;
      }
      return {read,list:deny,createDirectory:deny,applyChange(change){
        if(!versions.has(change.path)||versions.get(change.path)!==change.before)return deny();
        validate();
        const result=files.applyChange(change);
        versions.set(result.path,result.digest);
        return result;
      }};
    }
    // This map is scoped to the approved run, including earlier repair rounds.
    // Only a successful applyChange advances a version. A write that restores
    // the baseline removes the file from the net changes.
    function changeStatus(){
      const changed=base.files.flatMap((f,i)=>versions.get(f.path)===f.sha256?[]:[i]);
      const required=requiredPaths.map(p=>paths.indexOf(p));
      return {required,changed,missing:required.filter(i=>!changed.includes(i))};
    }
    function checkChanges(files,declared){
      const candidate=capture(files);
      requireCheck(candidate.files.every(f=>versions.get(f.path)===f.sha256),changed);
      const current=changeStatus();
      const valid=Array.isArray(declared)&&declared.length<=paths.length&&
        new Set(declared).size===declared.length&&Array.from(declared).every(i=>Number.isSafeInteger(i)&&i>=0&&i<paths.length);
      const reported=valid?[...declared].sort((a,b)=>a-b):[];
      const unreported=valid?current.changed.filter(i=>!reported.includes(i)):[];
      const overclaimed=valid?reported.filter(i=>!current.changed.includes(i)):[];
      const status=current.missing.length?'missing':declared===undefined?'undeclared':!valid?'invalid':
        unreported.length||overclaimed.length?'disagreement':'verified';
      const names=indexes=>indexes.map(i=>paths[i]);
      return {status,pass:status==='verified',changed:names(current.changed),missing:names(current.missing),
        declared:valid?names(reported):null,unreported:names(unreported),overclaimed:names(overclaimed),
        baselineDigest:base.digest,candidateDigest:candidate.digest,planDigest:plan.digest};
    }
    return {restrict,validate,...(requiredPaths?{changeStatus,checkChanges}:{})};
  }
  // This result can guide a worker, but cannot be used as read or acceptance evidence.
  async function precheckTest({spec,files,calibration:receipt,approval,attempt,operation,path,digest,deadline,signal,onStart}){
    assertPolicy(spec);
    requireCheck(expectations.handles(path)&&receipt?.pass&&calibration.intact(receipt,approval,receipt.attempt),
      '期待値の確認対象または校正記録を照合できません。');
    const current=files.read(path);
    requireCheck(current.path===path&&current.digest===digest&&sha256(current.content)===digest,changed);
    onStart?.();
    return expectations.inspect({path,content:current.content,attempt,operation,deadline,signal});
  }
  function validatePlan(parsed){
    if(parsed.ownerDecision.needed)return;
    requireCheck(parsed.criteria.length===rules.length&&rules.every(rule=>
      parsed.criteria.some(row=>row.id===rule.id&&row.evidence==='read'))&&
      parsed.capabilities.every(op=>['read','write'].includes(op)),
      '計画の条件ID・読み取り証拠・操作が承認した検収条件と一致しません。');
    // The approved descriptions, not model paraphrases, are authoritative.
    for(const item of parsed.criteria)item.description=rules.find(r=>r.id===item.id).description;
  }
  function summaryRows(proof){
    return proof.rows.map(row=>{
      const summary={id:row.id,pass:row.pass,category:row.category,evidenceDigest:canonicalDigest(row)};
      const inspection=inspectionById(row.id,qualityGroups,functionChecks);
      if(inspection===functionInspection&&!row.pass&&row.samples[0]?.reason==='candidate-failed')
        summary.issue='candidate-failed';
      if(isQualityInspection(inspection)&&!row.pass){
        const reason=row.samples[0]?.reason;
        summary.issue=row.category==='implementation'
          ? (reason==='tests-invalid'||reason==='candidate-failed'?reason:'missed-faults')
          : row.category==='acceptance-plan'
            ? (reason==='baseline-failed'||reason==='mutation-invalid'?reason:'inspection-invalid')
            : row.category;
      }
      if(inspection&&row.category==='implementation'){
        const failed=inspection.failures(row.samples[0]?.runner?.verdict?.counts?.failedChecks);
        if(failed.length)summary.failedChecks=failed;
      }
      return summary;
    });
  }
  async function verify({spec,files,attempt,approval,deadline,isActive,signal,iteration,calibration:receipt}){
    assertPolicy(spec);
    if(calibration)requireCheck(receipt?.pass===true&&calibration.intact(receipt,approval,receipt.attempt),
      'この承認に対する検査器の事前校正を確認できません。');
    const candidate=capture(files,true);
    const diff=changeset(base,candidate,scope,store.limits);
    requireCheck(requireDelta(diff),'承認された変更必須ファイルに差分がありません。');
    const ticket={id:attempt,approval,deadline,purpose:'integration',reservation:attempt,
      ...(calibration?{calibrationDigest:receipt.digest}:{}),
      reviewDigest:null,fixDigest:diff.changesetDigest,ruleDigest:plan.digest};
    const proof=checkedEvidence(await verifyChecks({plan,baseline:base,candidate,mode:'acceptance',
      ticket,runner,store,profiles,oracleStore,isActive,signal}));
    const rows=summaryRows(proof);
    const mismatches=stdoutMismatches(proof);
    const result={version:policy.version,iteration,attempt,approval,planDigest:plan.digest,baselineDigest:base.digest,
      ...(calibration?{calibration:receipt}:{}),
      ...(mismatches.length?{stdoutMismatches:mismatches}:{}),
      candidateDigest:candidate.digest,reviewDigest:ticket.reviewDigest,changesetDigest:diff.changesetDigest,
      changes:diff.changes.map(f=>({path:f.path,before:f.before.sha256,after:f.after.sha256})),
      pass:proof.pass,category:proof.category,rows,evidenceDigest:proof.digest};
    // Store immutable evidence and candidate bytes outside the writable project tree.
    const bytes=Buffer.from(JSON.stringify({candidate,baseline:base,proof}));
    const ref={sha256:store.put(bytes),size:bytes.length};
    const record={...result,ref};
    return {...record,digest:canonicalDigest(record)};
  }
  function confirm(files,record){
    requireCheck(capture(files).digest===record.candidateDigest,changed);
    requireCheck(intact(record),'検収証拠または候補を照合できません。納品を保留しました。');
  }
  function reviewSources(record,previousInspection){
    let previousCandidate,scopeOrigin;
    if(repairReview&&record.iteration>1){
      // Only a bound review from this approval can supply the repair baseline.
      // Its stored candidate is independent of worker text and the writable folder.
      const prior=previousInspection;
      requireCheck(record.version===2&&prior?.version===2&&prior.reviewRef&&
        prior.iteration===record.iteration-1&&prior.attempt!==record.attempt&&
        prior.approval===record.approval&&prior.planDigest===record.planDigest&&
        prior.baselineDigest===record.baselineDigest&&intact(prior),
        '修正直前の検査記録を照合できません。独立レビューを保留しました。');
      previousCandidate=JSON.parse(store.get(prior.ref)).candidate;
      if(findingPolicy?.repairScope){
        scopeOrigin=record.iteration===2?previousCandidate:JSON.parse(store.get(prior.reviewRef)).scopeOrigin;
        requireCheck(scopeOrigin,'修正範囲の基点を確認できません。');
      }
    }
    const {baseline,candidate}=JSON.parse(store.get(record.ref));
    return {baseline,candidate,store,policy,record,previousCandidate,scopeOrigin};
  }
  function reviewData(record,{compact=false,previousInspection}={}){
    const sources=reviewSources(record,previousInspection);
    if(findingPolicy?.referenceMode==='split-v1'&&record.iteration>1)
      return repairHandoff({...sources,previousInspection}).data(compact);
    return reviewEvidence({...sources,compact});
  }
  // Instances are private to this registration and one approved reviewer attempt.
  const sessions=new WeakMap();
  function openRepairReview(record,previousInspection){
    requireCheck(repairReview&&record.iteration>1&&record.reviewDigest===null&&intact(record),
      '修正差分を提示する検査記録を確認できません。');
    const sources=reviewSources(record,previousInspection);
    // The displayed diff follows each iteration. The permission boundary stays
    // at the first inspected version so an unresolved violation cannot age out.
    const session=repairHandoff({...sources,previousInspection});
    sessions.set(session,{digest:record.digest,previousInspection,scopeOrigin:sources.scopeOrigin});
    return session;
  }
  function readsMatch(candidate,review){
    const reads=review.criteria.flatMap(row=>row.evidence).filter(e=>e.kind==='read');
    return candidate.files.every(f=>reads.some(e=>e.path===f.path&&e.digest===f.sha256))&&
      reads.every(e=>candidate.files.some(f=>e.path===f.path&&e.digest===f.sha256));
  }
  // Preserve the original runner proof. A separate receipt binds its exact
  // version to the normalized review, without retroactively editing the proof.
  function bindReview(record,review,session){
    requireCheck(record.version===2&&record.reviewDigest===null&&intact(record),'独立検査の記録を照合できません。');
    let repair,scopeOrigin;
    if(repairReview&&record.iteration>1){
      const active=sessions.get(session);
      requireCheck(active?.digest===record.digest&&intact(active.previousInspection),
        '修正直前からの差分の提示記録を確認できません。');
      requireCheck(!session.continuity||session.continuity.matches(review,record),
        '確定した未達項目とレビューの判定が一致しません。');
      repair=session.receipt();
      scopeOrigin=active.scopeOrigin;
      if(findingPolicy?.repairScope)requireCheck(repair.scopeCheck?.originDigest===scopeOrigin.digest&&
        (!approvedReview(review)||repair.scopeCheck.status==='clear'),
        '修正範囲の確認を通過していないため、合格を記録できません。');
      requireCheck(repair.deliveries.length&&(!approvedReview(review)||repair.complete),
        '修正差分を確認できないため、納品を保留しました。');
    }
    if(approvedReview(review)){
      requireCheck(readsMatch(JSON.parse(store.get(record.ref)).candidate,review),
        'レビュー時の読み取り証拠と検収対象が一致しません。対象ファイルをすべて確認してください。');
    }
    const {digest,...body}=record;
    const bytes=Buffer.from(JSON.stringify({checkDigest:digest,review,...(repair?{repair}:{}),...(scopeOrigin?{scopeOrigin}:{})}));
    const bound={...body,...(repair?{repairDigest:canonicalDigest(repair)}:{}),reviewDigest:canonicalDigest(review),reviewRef:{sha256:store.put(bytes),size:bytes.length}};
    return {...bound,digest:canonicalDigest(bound)};
  }
  function intact(record){
    try{
      const {digest,...body}=record;
      const {reviewDigest,reviewRef,repairDigest,...fields}=body;
      if(![1,2].includes(record.version)||record.planDigest!==plan.digest||digest!==canonicalDigest(body))return false;
      const {baseline,candidate,proof}=JSON.parse(store.get(record.ref));
      checkedEvidence(proof);
      if(calibration&&(record.calibration?.pass!==true||record.calibration.digest!==proof.calibrationDigest||
        !calibration.intact(record.calibration,record.approval,record.calibration.attempt)))return false;
      if(record.version===1){
        if(findingPolicy?.repairScope)return false;
        if(repairDigest!==undefined||reviewRef||!reviewDigest||proof.reviewDigest!==reviewDigest)return false;
      }else{
        if(proof.reviewDigest!==null)return false;
        if(reviewDigest===null){
          if(reviewRef||repairDigest!==undefined)return false;
        }else{
          const linked=JSON.parse(store.get(reviewRef));
          const repair=linked.repair;
          if(findingPolicy?.referenceMode==='split-v1'&&record.iteration>1){
            if(!repair?.comparison||!repair.scopeCheck||
              !matching(repair.comparison,repairComparison(record,repair.scopeCheck,repair.previousDigest)))return false;
          }else if(repair?.comparison!==undefined)return false;
          if(findingPolicy?.repairScope&&record.iteration>1){
            if(!repair?.scopeCheck||!linked.scopeOrigin||
              (record.iteration===2&&linked.scopeOrigin.digest!==repair.previousDigest)||
              !matching(repair.scopeCheck,checkRepairScope({policy,store,baseline,candidate,scopeOrigin:linked.scopeOrigin}))||
              (approvedReview(linked.review)&&repair.scopeCheck.status!=='clear'))return false;
          }else if(linked.scopeOrigin!==undefined||repair?.scopeCheck!==undefined)return false;
          if(repair!==undefined||repairDigest!==undefined){
            if(!repair||repairDigest!==canonicalDigest(repair)||repair.checkDigest!==linked.checkDigest||
              repair.approval!==record.approval||repair.attempt!==record.attempt||repair.iteration!==record.iteration||
              repair.candidateDigest!==record.candidateDigest||repair.planDigest!==record.planDigest||
              repair.previousIteration!==record.iteration-1||repair.previousAttempt===record.attempt||
              !repair.deliveries.length||repair.complete!==(repair.missing.length===0&&!repair.contextIncomplete)||
              (approvedReview(linked.review)&&!repair.complete))return false;
          }
          if(linked.checkDigest!==canonicalDigest({...fields,reviewDigest:null})||
            canonicalDigest(linked.review)!==reviewDigest||
            (approvedReview(linked.review)&&!readsMatch(candidate,linked.review)))return false;
        }
      }
      const diff=changeset(baseline,candidate,scope,store.limits);
      if(!requireDelta(diff)||baseline.digest!==base.digest||record.baselineDigest!==base.digest||
        record.candidateDigest!==candidate.digest||record.changesetDigest!==diff.changesetDigest||
        !matching(record.changes,diff.changes.map(f=>({path:f.path,before:f.before.sha256,after:f.after.sha256})))||
        proof.digest!==record.evidenceDigest||proof.fixDigest!==record.changesetDigest||
        (record.stdoutMismatches!==undefined&&!matching(record.stdoutMismatches,stdoutMismatches(proof)))||
        proof.kind!=='acceptance'||!['attempt','approval','baselineDigest','candidateDigest','planDigest',
          'pass','category'].every(key=>proof[key]===record[key])||
        !matching(record.rows,summaryRows(proof)))return false;
      for(const file of [...baseline.files,...candidate.files])store.get(file);
      return true;
    }catch{return false;}
  }
  function inspectionTypes(spec){
    assertPolicy(spec);
    return rules.map(rule=>rule.oracleKind==='tests'?profiles.resolve(rule.profile).commands.test.parser:'stdout');
  }
  return Object.freeze({projectId,task,prepare,begin,validatePlan,verify,reviewData,openRepairReview,bindReview,confirm,intact,inspectionTypes,
    ...(expectations?{checksTest:expectations.handles,precheckTest}:{}),
    ...(calibration?{
      calibrate({spec,...options}){assertPolicy(spec);return calibration.run(options);},
      calibrationIntact:calibration.intact
    }:{})});
}

const approvedReview=review=>!review?.ownerDecision?.needed&&review?.criteria?.length>0&&
  review.criteria.every(row=>row.status==='verified');

export function acceptanceReview(review,result,policy){
  if(result.pass)return review;
  return {...review,criteria:review.criteria.map(row=>{
    const check=result.rows.find(item=>item.id===row.id);
    const proven=policy?.findingChecks?.referenceMode==='split-v1'&&row.status==='unverifiable'&&
      check?.pass===false&&check.category==='implementation';
    if(check?.pass||row.status!=='verified'&&!proven)return row;
    const inspection=inspectionById(row.id,policy?.qualityGroups,policy?.functionChecks);
    if(check?.category==='implementation'&&inspection===functionInspection){
      const names=inspection.failures(check.failedChecks).map(id=>inspection.labels[id]);
      return {...row,status:'unmet',cause:names.length?'関数の独立検査で不一致がありました（'+names.join('、')+'）。':
        '検査対象の関数を読み込んで正常に実行できるか確認してください。'};
    }
    if(check?.category==='implementation'&&isQualityInspection(inspection)){
      if(check.issue==='candidate-failed')return {...row,status:'unmet',cause:'正しい参照実装で通ったテストが候補では通りません。候補の実装を見直してください。'};
      if(check.issue==='tests-invalid')return {...row,status:'unmet',cause:'既存テストを保持し、正しい参照実装で追加テストが例外やスキップなく通るよう見直してください。'};
      const missed=inspection.failures(check.failedChecks).map(id=>inspection.labels[id]);
      return {...row,status:'unmet',cause:missed.length?'追加テストが検出できなかった条件（'+missed.join('、')+'）を検証してください。':
        '既存のテストを保ち、正しい実装と候補で全件合格するテストを追加してください。省略・実行エラーは検出に数えません。'};
    }
    if(check?.category==='implementation'&&check.failedChecks?.length)
      return {...row,status:'unmet',cause:'画面検査で未達の項目があります（'+check.failedChecks.join('、')+'）。'};
    if(check?.category==='implementation'&&result.stdoutMismatches?.includes(row.id)){
      return {...row,status:'unmet',cause:'検査は正常終了しましたが、標準出力が一致しません。モジュールの読み込み時にテストやログ出力が走っていないか確認してください。'};
    }
    return {...row,status:check?.category==='implementation'?'unmet':'unverifiable',
      cause:check?.category==='implementation'?'独立検査で条件を満たしませんでした。':'検査の実行結果を確定できませんでした。'};
  })};
}

// Feedback prose can vary even when the same independent check failed again.
// Unscored failures are only comparable on the exact same candidate.
export function repeatedQualityFailure(previous,current){
  if(!previous||!current||previous.approval!==current.approval||previous.planDigest!==current.planDigest||
    previous.iteration+1!==current.iteration||current.category!=='implementation')return false;
  if(current.rows.some((row,i)=>row.pass&&!previous.rows[i]?.pass))return false;
  const outstanding=record=>record.rows.filter(row=>!row.pass&&row.issue)
    .map(({id,issue,failedChecks})=>({id,issue,failures:failedChecks?.length?failedChecks:record.candidateDigest}));
  const after=outstanding(current);
  return after.length>0&&matching(outstanding(previous),after);
}

export function acceptanceView({policy,record,approval,inboxDigest,acceptance,review,completed,calibration,plannerAttempt,repairReceipt,priorCheck}){
  if(policy.calibrationRequired){
    if(!calibration&&!record&&!completed)return {...policy,calibration:{state:'pending'},state:'pending',delivered:false};
    if(!acceptance?.calibrationIntact?.(calibration,approval,plannerAttempt)||
      (record&&record.calibration?.digest!==calibration.digest))
      return {...policy,calibration:{state:'invalid'},state:'invalid',delivered:false};
    const {pass,category,evidenceDigest,failedCheck}=calibration;
    policy={...policy,calibration:{state:pass?'passed':'failed',category,evidenceDigest,...(failedCheck?{failedCheck}:{})}};
    if(!pass)return {...policy,state:'unconfirmed',delivered:false};
  }
  if(!record)return {...policy,state:completed?'invalid':'pending',delivered:false};
  const {digest,...body}=record;
  const valid=record.version===policy.version&&digest===canonicalDigest(body)&&acceptance?.intact(record)&&record.planDigest===policy.planDigest&&
    record.baselineDigest===policy.baselineDigest&&record.approval===approval&&
    (record.repairDigest===undefined||repairReceipt&&canonicalDigest(repairReceipt)===record.repairDigest&&
      priorCheck?.digest===repairReceipt.previousCheck&&priorCheck.approval===approval&&
      priorCheck.candidateDigest===repairReceipt.previousDigest&&priorCheck.attempt===repairReceipt.previousAttempt&&
      priorCheck.iteration===repairReceipt.previousIteration&&acceptance.intact(priorCheck))&&
    (!completed||record.pass&&approvedReview(review)&&record.reviewDigest===canonicalDigest(review))&&
    (!record.pass||record.rows.length===policy.checks.length&&policy.checks.every(c=>record.rows.some(r=>r.id===c.id&&r.pass)));
  if(!valid)return {...policy,state:'invalid',delivered:false};
  const delivered=completed&&record.pass&&digest===inboxDigest;
  return {...policy,state:record.pass?(completed?'passed':'checked'):record.category==='implementation'?'failed':'unconfirmed',
    delivered,record,...(completed&&record.pass?{receiptState:inboxDigest==null?'missing':delivered?'matched':'mismatch'}:{})};
}
