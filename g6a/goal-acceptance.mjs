// Optional host policy for a single, pre-registered four-stage project goal.
// The browser and model supply neither commands nor the baseline or test oracle.
import {canonicalDigest} from './runner-profile.mjs';
import {inspectionById,runTimeMutationCheck} from './inspection-checks.mjs';
import {goalReadMode} from './goal-read-mode.mjs';
import {loadOracle} from './acceptance-plan.mjs';
import {verifyChecks,checkedEvidence} from './acceptance-run.mjs';
import {reviewEvidence} from './goal-review-evidence.mjs';
import {manifest,changeset,verifyManifest,sha256} from './tree-store-v2.mjs';
import {GoalLoopError} from './goal-loop.mjs';
import {TrustedProjectFileError} from './trusted-project-files.mjs';

const requireCheck=(ok,message)=>{
  if(!ok)throw new GoalLoopError('acceptance-boundary',message);
};
const matching=(a,b)=>canonicalDigest(a)===canonicalDigest(b);
const changed='検収対象のファイルが変更されました。対象と基点を確認して依頼を作り直してください。';

export function goalAcceptance({projectId,folderBinding,task,baseline,checks,store,profiles,runner,oracleStore,promptStyle,editMode,contextMode,testDesign}){
  requireCheck(promptStyle===undefined||promptStyle==='scoped-v1','工程別の指示形式を確認してください。');
  requireCheck(editMode===undefined||editMode==='diff-v1','既存ファイルの編集形式を確認してください。');
  requireCheck(contextMode===undefined||editMode==='diff-v1'&&
    (contextMode==='focused-v1'||goalReadMode(contextMode).windowed&&promptStyle==='scoped-v1'),
    'ファイルの送信形式と差分編集の設定を確認してください。');
  const base=verifyManifest(baseline,store.limits);
  const paths=base.files.map(file=>file.path);
  requireCheck(paths.length>0&&paths.length<=32&&base.files.every(f=>f.mode==='100644'),'検収対象を確認してください。');
  const scope=paths.map(path=>({path,ops:['edit']}));
  requireCheck(checks.length>0&&checks.length<=12&&new Set(checks.map(c=>c.id)).size===checks.length,
    '検収条件を確認してください。');
  const rules=structuredClone(checks);
  for(const rule of rules){
    requireCheck(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(rule.id)&&typeof rule.description==='string'&&
      !!rule.description.trim()&&Buffer.byteLength(rule.description)<=800&&
      rule.protection.length===0&&matching(rule.inputs,paths),'検収方法を確認してください。');
    const profile=profiles.resolve(rule.profile);
    if(rule.oracleKind==='tests'&&rule.phase==='test'){
      const inspection=inspectionById(rule.id);
      requireCheck(inspection&&rule.method==='cli'&&rule.requirementKind==='bug'&&
        profile.commands.test?.parser===inspection.parser&&
        loadOracle(rule,oracleStore).expected===canonicalDigest({result:'pass',counts:inspection.counts([])}),
        '登録済みの独立検査を確認してください。');
    }else requireCheck(rule.id!==runTimeMutationCheck.id&&rule.oracleKind==='stdout'&&rule.phase==='static-check','検収方法を確認してください。');
  }
  // Test design affects the approved instructions, never the independent oracle.
  requireCheck(testDesign===undefined||testDesign==='argument-roles-v1'&&promptStyle==='scoped-v1'&&
    rules.some(rule=>rule.id===runTimeMutationCheck.id),'日時のテスト設計と独立検査の登録を確認してください。');
  const plan={checks:rules,digest:canonicalDigest({baseline:base.digest,checks:rules})};
  // v2 approvals explicitly cover the pre-review checks and reviewer disclosure.
  // Old receipts remain readable, but a v1 draft cannot start under these rules.
  const policy={version:2,baselineDigest:base.digest,planDigest:plan.digest,paths,
    ...(promptStyle?{promptStyle}:{}),
    ...(editMode?{editMode}:{}),
    ...(contextMode?{contextMode}:{}),
    ...(testDesign?{testDesign}:{}),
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
    return {restrict,validate};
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
      const inspection=inspectionById(row.id);
      if(inspection&&row.category==='implementation'){
        const failed=inspection.failures(row.samples[0]?.runner?.verdict?.counts?.failedChecks);
        if(failed.length)summary.failedChecks=failed;
      }
      return summary;
    });
  }
  async function verify({spec,files,attempt,approval,deadline,isActive,signal,iteration}){
    assertPolicy(spec);
    const candidate=capture(files,true);
    const diff=changeset(base,candidate,scope,store.limits);
    const ticket={id:attempt,approval,deadline,purpose:'integration',reservation:attempt,
      reviewDigest:null,fixDigest:diff.changesetDigest,ruleDigest:plan.digest};
    const proof=checkedEvidence(await verifyChecks({plan,baseline:base,candidate,mode:'acceptance',
      ticket,runner,store,profiles,oracleStore,isActive,signal}));
    const rows=summaryRows(proof);
    const mismatches=stdoutMismatches(proof);
    const result={version:policy.version,iteration,attempt,approval,planDigest:plan.digest,baselineDigest:base.digest,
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
  function reviewData(record,{compact=false}={}){
    const {baseline,candidate}=JSON.parse(store.get(record.ref));
    return reviewEvidence({baseline,candidate,store,policy,record,compact});
  }
  function readsMatch(candidate,review){
    const reads=review.criteria.flatMap(row=>row.evidence).filter(e=>e.kind==='read');
    return candidate.files.every(f=>reads.some(e=>e.path===f.path&&e.digest===f.sha256))&&
      reads.every(e=>candidate.files.some(f=>e.path===f.path&&e.digest===f.sha256));
  }
  // Preserve the original runner proof. A separate receipt binds its exact
  // version to the normalized review, without retroactively editing the proof.
  function bindReview(record,review){
    requireCheck(record.version===2&&record.reviewDigest===null&&intact(record),'独立検査の記録を照合できません。');
    if(approvedReview(review)){
      requireCheck(readsMatch(JSON.parse(store.get(record.ref)).candidate,review),
        'レビュー時の読み取り証拠と検収対象が一致しません。対象ファイルをすべて確認してください。');
    }
    const {digest,...body}=record;
    const bytes=Buffer.from(JSON.stringify({checkDigest:digest,review}));
    const bound={...body,reviewDigest:canonicalDigest(review),reviewRef:{sha256:store.put(bytes),size:bytes.length}};
    return {...bound,digest:canonicalDigest(bound)};
  }
  function intact(record){
    try{
      const {digest,...body}=record;
      const {reviewDigest,reviewRef,...fields}=body;
      if(![1,2].includes(record.version)||record.planDigest!==plan.digest||digest!==canonicalDigest(body))return false;
      const {baseline,candidate,proof}=JSON.parse(store.get(record.ref));
      checkedEvidence(proof);
      if(record.version===1){
        if(reviewRef||!reviewDigest||proof.reviewDigest!==reviewDigest)return false;
      }else{
        if(proof.reviewDigest!==null)return false;
        if(reviewDigest===null){
          if(reviewRef)return false;
        }else{
          const linked=JSON.parse(store.get(reviewRef));
          if(linked.checkDigest!==canonicalDigest({...fields,reviewDigest:null})||
            canonicalDigest(linked.review)!==reviewDigest||
            (approvedReview(linked.review)&&!readsMatch(candidate,linked.review)))return false;
        }
      }
      const diff=changeset(baseline,candidate,scope,store.limits);
      if(baseline.digest!==base.digest||record.baselineDigest!==base.digest||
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
  return Object.freeze({projectId,prepare,begin,validatePlan,verify,reviewData,bindReview,confirm,intact,inspectionTypes});
}

const approvedReview=review=>!review?.ownerDecision?.needed&&review?.criteria?.length>0&&
  review.criteria.every(row=>row.status==='verified');

export function acceptanceReview(review,result){
  if(result.pass)return review;
  return {...review,criteria:review.criteria.map(row=>{
    const check=result.rows.find(item=>item.id===row.id);
    if(check?.pass||row.status!=='verified')return row;
    if(check?.category==='implementation'&&row.id===runTimeMutationCheck.id){
      const missed=runTimeMutationCheck.failures(check.failedChecks).map(id=>runTimeMutationCheck.labels[id]);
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

export function acceptanceView({policy,record,approval,inboxDigest,acceptance,review,completed}){
  if(!record)return {...policy,state:completed?'invalid':'pending',delivered:false};
  const {digest,...body}=record;
  const valid=record.version===policy.version&&digest===canonicalDigest(body)&&acceptance?.intact(record)&&record.planDigest===policy.planDigest&&
    record.baselineDigest===policy.baselineDigest&&record.approval===approval&&
    (!completed||record.pass&&approvedReview(review)&&record.reviewDigest===canonicalDigest(review))&&
    (!record.pass||record.rows.length===policy.checks.length&&policy.checks.every(c=>record.rows.some(r=>r.id===c.id&&r.pass)));
  if(!valid)return {...policy,state:'invalid',delivered:false};
  const delivered=completed&&record.pass&&digest===inboxDigest;
  return {...policy,state:record.pass?(completed?'passed':'checked'):record.category==='implementation'?'failed':'unconfirmed',
    delivered,record,...(completed&&record.pass?{receiptState:inboxDigest==null?'missing':delivered?'matched':'mismatch'}:{})};
}
