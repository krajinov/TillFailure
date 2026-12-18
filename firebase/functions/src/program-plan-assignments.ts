import { randomUUID } from 'node:crypto';
import { Firestore, Timestamp } from 'firebase-admin/firestore';
import { verifiedEmulatorIdentity } from './invitations.js';
import { requireProvisioningEmulators } from './provisioning.js';
import { participantUid, strictPathIdentifier } from './input-validation.js';
import { exerciseExact as exact, exerciseBytes as bytes, exerciseId } from './custom-exercise-contract.js';
import { ASSIGNMENT_AUTHORITY, assignmentCopyHash, DAY_MS, millis } from './assignment-feasibility-contract.js';
import { planBinding, planCopy, planDecision, planDescriptor, planExecution, planHash, materializePlan, validPlanDecision, discriminateGraph, PLAN_KIND } from './assignment-plan-feasibility.js';
import { readPacket, serverTimeBound } from './assignment-plan-packets-feasibility.js';
import { assignmentAuthority, assignmentAdmission, assignmentHeader, assignmentDocumentDto, assignmentStoredDocuments } from './program-assignments.js';
import { requireAssignmentCoverage } from './assignment-coverage.js';
import { validVersionId } from './program-publication-contract.js';
type Data=Record<string,any>;
const fail=(reason='assignment-unavailable'):never=>{throw Error(reason);};
// Separate from old single-workout issuance. Remains closed until the PR2b gates pass.
export const PLAN_ISSUANCE_ENABLED=false;
export const planOperation=(action:unknown)=>['assignment-plan-source','assignment-plan-prepare','assignment-plan-preview-item','assign-program-plan','assignment-packet'].includes(action as string);

/** Guarded emulator-only integration. Tests can exercise the writer without opening the callable gate. */
export async function programPlanAssignmentOperation(db:Firestore,caller:string|undefined,raw:unknown,clock:()=>number=Date.now,beforeWrites?:()=>Promise<void>,issuance=PLAN_ISSUANCE_ENABLED) {
 requireProvisioningEmulators();if(!caller)fail('unauthorized');const uid=participantUid(caller,'caller'),user=await verifiedEmulatorIdentity(uid),d=raw as Data;
 const mutation=d?.action==='assign-program-plan',preview=d?.action==='assignment-plan-preview-item',prepare=d?.action==='assignment-plan-prepare',source=d?.action==='assignment-plan-source',packet=d?.action==='assignment-packet';
 const fields=source?['action','workspaceId','clientUid','templateId','versionId']:mutation?['action','workspaceId','idempotencyKey','assignmentPlan']:prepare?['action','workspaceId','clientUid','templateId','versionId','scheduledInstantsMillis']:preview?['action','workspaceId','clientUid','assignmentPlan','workoutId','itemId']:packet?['action','workspaceId','clientUid','assignmentId','kind','packetIndex','metadataHash']:[];
 if(!fields.length || !exact(d,fields) || bytes({data:d})>32768)fail();
 const wid=participantUid(strictPathIdentifier(d.workspaceId,'workspace'),'workspace');
 if(mutation)planBinding(uid,d);
 if(mutation && !issuance)fail('plan-issuance-disabled');
 const a=mutation || preview?d.assignmentPlan:null,client=participantUid(mutation?a.clientUid:d.clientUid,'client');if(client===uid)fail('unauthorized');
 if(source && (!exerciseId(d.templateId) || !validVersionId(d.versionId)))fail();
 if(prepare && (!exerciseId(d.templateId) || !validVersionId(d.versionId) || !Array.isArray(d.scheduledInstantsMillis) || d.scheduledInstantsMillis.length<1 || d.scheduledInstantsMillis.length>3 || !d.scheduledInstantsMillis.every(millis)))fail();
 if(preview){planDescriptor({action:'assign-program-plan',workspaceId:wid,idempotencyKey:'or1-b91f0176ec74475e8cf7406e25b7e9d3-preview',assignmentPlan:a});if(a.clientUid!==client || !exerciseId(d.workoutId) || !exerciseId(d.itemId))fail();}
 if(packet && (!exerciseId(d.assignmentId) || !['metadata','items','final'].includes(d.kind) || !Number.isInteger(d.packetIndex) || d.packetIndex<0 || d.packetIndex>7 || (d.metadataHash!==null && (typeof d.metadataHash!=='string' || !/^[a-f0-9]{64}$/.test(d.metadataHash)))))fail();
 const target=await verifiedEmulatorIdentity(client);await assignmentAdmission(db,uid,clock);
 const started=clock(),aid=randomUUID(),planIds=Array.from({length:3},()=>randomUUID());
 return db.runTransaction(async tx=>{
  const deadline=()=>{const now=clock();if(!millis(now) || now<started || now-started>=5000)fail();};deadline();
  if(mutation)await requireAssignmentCoverage(tx,db,d.idempotencyKey);
  const authority=await assignmentAuthority(tx,db,uid,client,wid,user.email!.toLowerCase(),target.email!.toLowerCase());
  let result:Data;
  if(packet) {
   const base=`users/${client}/workspaces/${wid}/assignedPrograms/${d.assignmentId}`,h=assignmentHeader((await tx.get(db.doc(base))).data(),client,wid,d.assignmentId);
   if(h.trainerId!==uid || h.accessExpiresAtMillis<=clock())fail('unauthorized');
   const inventory=(await tx.get(db.doc(`${base}/manifests/download`))).data();
   if(!inventory || bytes(inventory)>8192 || !Array.isArray(inventory.requiredPaths) || inventory.requiredPaths.length<4 || inventory.requiredPaths.length>19 || inventory.requiredPaths.some((p:unknown)=>typeof p!=='string' || !/^snapshots\/content(?:\/workouts\/[a-f0-9-]{36}(?:\/exercises\/[a-f0-9-]{36})?)?$|^plannedWorkouts\/[a-f0-9-]{36}$/.test(p)) || new Set(inventory.requiredPaths).size!==inventory.requiredPaths.length)fail();
   const docs=new Map<string,Data>([[base,h],[`${base}/manifests/download`,inventory!]]);
   for(const s of await tx.getAll(...inventory!.requiredPaths.map((p:string)=>db.doc(`${base}/${p}`)))) {if(!s.exists || bytes(s.data())>24576)fail();docs.set(s.ref.path,assignmentDocumentDto(s.data()!));}
   result=readPacket(client,wid,d.assignmentId,docs,d.kind,d.packetIndex,d.metadataHash,serverTimeBound(started,clock(),h.accessExpiresAtMillis));
  }else {
   if(mutation) {
    const b=planBinding(uid,d),[receipt,legacy]=await tx.getAll(db.doc(`lifecycleCommands/${b.id}`),db.doc(`assignmentCommands/${b.id}`));
    if(legacy!.exists)fail('outcome-unavailable');
    if(ASSIGNMENT_AUTHORITY.filter(k=>k!=='workspaceMembershipRevision').some(k=>authority[k]!==a.authority[k]))fail('unauthorized');
    if(receipt!.exists) {
     const r=receipt!.data()!;
     if(bytes(r)>4096 || !exact(r,['schemaVersion','commandKind','callerUid','workspaceId','requestHash','result','committedAt']) || r.schemaVersion!==1 || r.commandKind!==PLAN_KIND || r.callerUid!==uid || r.workspaceId!==wid || r.requestHash!==b.hash || !(r.committedAt instanceof Timestamp) || !millis(r.committedAt.toMillis()) || r.committedAt.nanoseconds%1000000!==0 || !validPlanDecision(d,r.result))fail('outcome-unavailable');
     deadline();return {...r.result,replayed:true};
    }
    if(ASSIGNMENT_AUTHORITY.some(k=>authority[k]!==a.authority[k]))fail('unauthorized');
   }
   const tid=a?.templateId??d.templateId,vid=a?.versionId??d.versionId,stored=(await tx.get(db.doc(`workspaces/${wid}/programTemplates/${tid}/versions/${vid}`))).data();
   if(!stored || !(stored.publishedAt instanceof Timestamp) || stored.publishedAt.nanoseconds%1000000!==0)fail('assignment-source-unavailable');
   const v:Data={...stored,publishedAtMillis:stored!.publishedAt.toMillis()};delete (v as Data).publishedAt;
   const copy=planCopy(v,uid,wid,tid);if(v.versionId!==vid)fail();
   if(source) {
    result={workspaceId:wid,clientUid:client,templateId:tid,versionId:vid,sourceContentHash:v.contentHash,snapshotHash:assignmentCopyHash(copy),preview:{copyPolicyVersion:1,title:copy.title,description:copy.description,workouts:copy.workouts.map((w:Data)=>({id:w.id,title:w.title,itemIds:w.items.map((i:Data)=>i.id)}))}};
   }else if(prepare) {
    if(copy.workouts.length!==d.scheduledInstantsMillis.length)fail('plan-schedule-invalid');
    const occurrences=copy.workouts.map((w:Data,i:number)=>({plannedWorkoutId:planIds[i],workoutId:w.id,scheduledInstantMillis:d.scheduledInstantsMillis[i]}));
    const assignmentPlan={assignmentId:aid,clientUid:client,templateId:tid,versionId:vid,versionNumber:v.versionNumber,sourceContentHash:v.contentHash,copyPolicyVersion:1,snapshotHash:assignmentCopyHash(copy),authority,preparedAtMillis:clock(),accessExpiresAtMillis:occurrences.at(-1).scheduledInstantMillis+DAY_MS,schedulePolicyVersion:2,expectedHorizonRevision:0,horizonRevision:1,planHash:planHash(occurrences),occurrences};
    planDescriptor({action:'assign-program-plan',workspaceId:wid,idempotencyKey:'or1-b91f0176ec74475e8cf7406e25b7e9d3-preview',assignmentPlan});
    result={workspaceId:wid,assignmentPlan,preview:{copyPolicyVersion:1,title:copy.title,description:copy.description,workouts:copy.workouts.map((w:Data)=>({id:w.id,title:w.title,itemIds:w.items.map((i:Data)=>i.id)}))}};
   }else if(preview) {
    if(ASSIGNMENT_AUTHORITY.some(k=>authority[k]!==a.authority[k]) || v.contentHash!==a.sourceContentHash || v.versionNumber!==a.versionNumber || assignmentCopyHash(copy)!==a.snapshotHash || JSON.stringify(copy.workouts.map((w:Data)=>w.id))!==JSON.stringify(a.occurrences.map((o:Data)=>o.workoutId)) || planExecution(a,clock())!=='current')fail();
    const item=copy.workouts.find((w:Data)=>w.id===d.workoutId)?.items.find((i:Data)=>i.id===d.itemId);if(!item)fail();
    result={workspaceId:wid,clientUid:client,workoutId:d.workoutId,sourceContentHash:v.contentHash,snapshotHash:a.snapshotHash,item};
   }else {
    let status=planExecution(a,clock());
    if(status==='current')status=v.versionNumber!==a.versionNumber || v.contentHash!==a.sourceContentHash?'plan-source-conflict':assignmentCopyHash(copy)!==a.snapshotHash?'plan-copy-conflict':'plan-created';
    const docs=status==='plan-created'?materializePlan(d,v,uid):new Map<string,Data>(),base=`users/${client}/workspaces/${wid}/assignedPrograms/${a.assignmentId}`,indexPath=`workspaces/${wid}/assignedPrograms/${a.assignmentId}`;
    const occupied=docs.size?await tx.getAll(db.doc(base),db.doc(indexPath)):[];
    if(occupied.some(s=>s.exists)) {
     if(!occupied[0]!.exists || !occupied[1]!.exists)fail('assignment-integrity-unavailable');
     const h=assignmentHeader(occupied[0]!.data(),client,wid,a.assignmentId),index=occupied[1]!.data()!;
     const expected={schemaVersion:1,workspaceId:wid,clientId:client,assignmentId:a.assignmentId,trainerId:uid,status:'active',revision:1,...(h.schedulePolicyVersion===2?{schedulePolicyVersion:2,horizonRevision:1,planHash:h.planHash}:{})};
     if(h.trainerId!==uid || bytes(index)>4096 || !exact(index,Object.keys(expected)) || Object.entries(expected).some(([k,v])=>index[k]!==v))fail('assignment-integrity-unavailable');
     status='plan-id-conflict';
    }
    if(beforeWrites)await beforeWrites();deadline();if(planExecution(a,clock())!=='current')status='plan-schedule-conflict';
    const decision=planDecision(d,status),b=planBinding(uid,d);
    if(status==='plan-created') {if(docs.size+2>24)fail();for(const [p,v]of assignmentStoredDocuments(docs))tx.create(db.doc(p),v);tx.update(db.doc(`workspaces/${wid}`),{membershipRevision:authority.workspaceMembershipRevision+1});}
    tx.create(db.doc(`lifecycleCommands/${b.id}`),{schemaVersion:1,commandKind:PLAN_KIND,callerUid:uid,workspaceId:wid,requestHash:b.hash,result:decision,committedAt:Timestamp.fromMillis(clock())});
    result={...decision,replayed:false};
   }
  }
  deadline();if(bytes({result})>65536)fail('assignment-response-oversize');return result;
 },{maxAttempts:3});
}
