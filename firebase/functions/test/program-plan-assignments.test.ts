import assert from 'node:assert/strict';
import { beforeEach,describe,it } from 'node:test';
import { getAuth } from 'firebase-admin/auth';
import { Timestamp } from 'firebase-admin/firestore';
import { emulatorFirestore,SPIKE_PROJECT_ID } from '../src/environment.js';
import { programPlanAssignmentOperation as operation,PLAN_ISSUANCE_ENABLED } from '../src/program-plan-assignments.js';
import { programAssignmentOperation,assignmentDocumentDto } from '../src/program-assignments.js';
import { planBinding,planHash,planCopy,materializePlan,validatePlanGraph } from '../src/assignment-plan-feasibility.js';
import { assignmentCopyHash } from '../src/assignment-feasibility-contract.js';
import { publicationContentHash,publicationDraft,publicationDraftHash } from '../src/program-publication-contract.js';
import { PacketAssembly } from '../src/assignment-plan-packets-feasibility.js';
import { createAssignmentFixture,attestIndependentAssignmentFixture } from './assignment-pr1b-fixture.js';
import { planFixture } from './assignment-plan-fixture.js';
import { resolveOwnCommand,resolutionBinding } from '../src/command-resolution.js';
import { RESOLUTION_GENERATION } from '../src/command-identity.js';
import { clientRevocationOperation } from '../src/client-revocation.js';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { initializeApp,deleteApp } from 'firebase/app';
import { getAuth as clientAuth,connectAuthEmulator,signInAnonymously,signInWithEmailAndPassword,getIdTokenResult,signOut } from 'firebase/auth';
import { getFirestore,connectFirestoreEmulator,getDocFromServer,getDocsFromServer,collection,doc,terminate,Timestamp as ClientTimestamp } from 'firebase/firestore';
import { assignmentRulesFixture } from './assignment-pr1a-fixture.js';
import { materializeAssignment, validateClientAssignmentDocuments } from '../src/assignment-feasibility-contract.js';
import { assignmentStoredDocuments } from '../src/program-assignments.js';
const db=emulatorFirestore(),auth=getAuth();
let f:any;
const run=(d:any=f.descriptor,clock?:()=>number,barrier?:()=>Promise<void>)=>operation(db,'A',d,clock,barrier,true);
const read=(action:string,extra:any={})=>run({action,workspaceId:'w',clientUid:'B',...extra});
const resolve=(d:any=f.descriptor)=>resolveOwnCommand(db,'A',{protocolVersion:1,descriptor:d});
const base=()=>`users/B/workspaces/w/assignedPrograms/${f.descriptor.assignmentPlan.assignmentId}`;
async function full(d=f.descriptor) {
 const expected=materializePlan(d,f.version,'A'),actual=new Map<string,any>();
 for(const [p]of expected){const s=await db.doc(p).get();assert.ok(s.exists,p);if(p.startsWith('users/'))actual.set(p,assignmentDocumentDto(s.data()!));}
 assert.ok(validatePlanGraph('B','w',d.assignmentPlan.assignmentId,actual));return actual;
}
describe('M7 PR2b integrated full-plan writer and bounded packets (isolated reset project)',()=>{
 beforeEach(async()=>{
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${SPIKE_PROJECT_ID}/databases/(default)/documents`,{method:'DELETE'});
  for(const uid of ['A','B','C'])await auth.deleteUser(uid).catch(()=>{});
  const old=await createAssignmentFixture(db,'A','B','w',12,true),p=planFixture(3,12,'😀',true);
  const {schemaVersion,versionId,versionNumber,draftRevision,draftHash,contentHash,publishedAtMillis,...content}=p.version;
  content.ownerUid='A';content.workspaceId='w';
  const version={...p.version,...content,versionId:'v0000000001',versionNumber:1,draftRevision:1,publishedAtMillis:old.version.publishedAtMillis,contentHash:publicationContentHash(content),draftHash:publicationDraftHash(publicationDraft(content))};
  const stored:any={...version,publishedAt:Timestamp.fromMillis(version.publishedAtMillis)};delete stored.publishedAtMillis;
  await db.doc(`workspaces/w/programTemplates/${version.templateId}/versions/${version.versionId}`).set(stored);
  const now=Date.now(),occurrences=p.descriptor.assignmentPlan.occurrences.map((o:any,i:number)=>({...o,scheduledInstantMillis:now+3600000*(i+1)}));
  const copy=planCopy(version,'A','w',version.templateId);
  f={version,descriptor:{...p.descriptor,workspaceId:'w',assignmentPlan:{...p.descriptor.assignmentPlan,clientUid:'B',versionId:version.versionId,versionNumber:1,authority:old.descriptor.assignment.authority,sourceContentHash:version.contentHash,snapshotHash:assignmentCopyHash(copy),preparedAtMillis:now,accessExpiresAtMillis:occurrences.at(-1).scheduledInstantMillis+86400000,occurrences,planHash:planHash(occurrences)}}};
  await attestIndependentAssignmentFixture(db,'m7-pr2b-reset');
 });
 it('keeps normal issuance closed while authenticated bounded preparation and complete preview remain available',async()=>{
  assert.equal(PLAN_ISSUANCE_ENABLED,false);await assert.rejects(operation(db,'A',f.descriptor),/plan-issuance-disabled/);
  const source=await read('assignment-plan-source',{templateId:f.version.templateId,versionId:f.version.versionId});assert.equal(source.preview.workouts.length,3);
  const p=await read('assignment-plan-prepare',{templateId:f.version.templateId,versionId:f.version.versionId,scheduledInstantsMillis:f.descriptor.assignmentPlan.occurrences.map((o:any)=>o.scheduledInstantMillis)});
  for(const w of p.preview.workouts)for(const itemId of w.itemIds){const r=await read('assignment-plan-preview-item',{assignmentPlan:p.assignmentPlan,workoutId:w.id,itemId});assert.deepEqual(r.item,f.version.workouts.find((x:any)=>x.id===w.id).items.find((x:any)=>x.id===itemId));}
  await assert.rejects(read('assignment-plan-preview-item',{assignmentPlan:p.assignmentPlan,workoutId:p.preview.workouts[1].id,itemId:p.preview.workouts[0].itemIds[0]}));
  assert.equal((await db.collection('lifecycleCommands').get()).size,0);
 });
 it('atomically creates every document, exact receipt, revision fence; exact replay and own resolution preserve bytes',async()=>{
  assert.equal(resolutionBinding('A',{protocolVersion:1,descriptor:f.descriptor}).hash,planBinding('A',f.descriptor).hash);
  assert.equal((await run()).status,'plan-created');const before=await full();assert.equal(before.size,21);
  assert.equal((await db.doc('workspaces/w').get()).get('membershipRevision'),2);
  assert.equal((await run()).replayed,true);assert.equal((await resolve()).outcome,'applied');assert.deepEqual(await full(),before);
  assert.equal((await programAssignmentOperation(db,'A',{action:'assignment-list',workspaceId:'w',clientUid:'B',after:null})).items[0].schedulePolicyVersion,2);
  await assert.rejects(run({...f.descriptor,assignmentPlan:{...f.descriptor.assignmentPlan,snapshotHash:'a'.repeat(64)}}));
 });
 it('retains both namespaces, whole-key conflicts, coverage provenance and resolver-first absence fence',async()=>{
  const b=planBinding('A',f.descriptor);await db.doc(`assignmentCommands/${b.id}`).create({corrupt:true});await assert.rejects(run());await assert.rejects(resolve());await db.doc(`assignmentCommands/${b.id}`).delete();
  const own=await resolve();assert.equal(own.outcome,'not-applied-fenced');await assert.rejects(run());assert.equal((await db.doc(base()).get()).exists,false);
  await assert.rejects(resolve({...f.descriptor,assignmentPlan:{...f.descriptor.assignmentPlan,snapshotHash:'a'.repeat(64)}}));
  await db.doc('workspaces/w/memberships/A').update({status:'revoked'});assert.equal((await resolve()).outcome,'not-applied-fenced');
 });
 it('same-key writers and resolver/writer races produce one whole effect',async()=>{
  const pair=await Promise.all([run(),run()]);assert.equal(pair.filter(x=>!x.replayed).length,1);await full();assert.equal((await resolve()).outcome,'applied');
 });
 it('writer held after absence serializes with resolver on the same key',async()=>{
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(r=>release=r),ready=new Promise<void>(r=>entered=r);
  const writing=run(f.descriptor,undefined,async()=>{entered();await held;});await ready;const resolving=resolve();release();assert.equal((await writing).status,'plan-created');assert.equal((await resolving).outcome,'applied');await full();
 });
 it('every orphan child type and corrupt parent/index abort without receipt or revision changes',async()=>{
  const graph=materializePlan(f.descriptor,f.version,'A');
  for(const path of graph.keys()) {
   await db.doc(path).create({corrupt:true});await assert.rejects(run());assert.equal((await db.doc(`lifecycleCommands/${planBinding('A',f.descriptor).id}`).get()).exists,false);assert.equal((await db.doc('workspaces/w').get()).get('membershipRevision'),1);await db.doc(path).delete();
  }
  await assert.rejects(run(f.descriptor,undefined,async()=>{throw Error('injected-failure');}));assert.equal((await db.doc(base()).get()).exists,false);
 });
 it('durably binds source/copy/schedule conflicts and denies changed policy, order, expiry or authority',async()=>{
  for(const [field,status]of [['sourceContentHash','plan-source-conflict'],['snapshotHash','plan-copy-conflict']]){
   const d={...f.descriptor,idempotencyKey:`or1-${RESOLUTION_GENERATION}-plan-conflict-${field}`,assignmentPlan:{...f.descriptor.assignmentPlan,[field!]:'a'.repeat(64)}};
   assert.equal((await run(d)).status,status);assert.equal((await resolve(d)).outcome,'not-applied-conflict');assert.equal((await run(d)).replayed,true);
  }
  assert.equal((await run(f.descriptor,()=>f.descriptor.assignmentPlan.occurrences[0].scheduledInstantMillis)).status,'plan-schedule-conflict');
  for(const change of [{schedulePolicyVersion:1},{horizonRevision:2},{accessExpiresAtMillis:f.descriptor.assignmentPlan.accessExpiresAtMillis+1},{occurrences:[...f.descriptor.assignmentPlan.occurrences].reverse()}])await assert.rejects(run({...f.descriptor,assignmentPlan:{...f.descriptor.assignmentPlan,...change}}));
 });
 it('fresh authority loss denies prepare, packets and replay; own proof remains content-free',async()=>{
  await run();await auth.updateUser('B',{disabled:true});await assert.rejects(run());await assert.rejects(read('assignment-packet',{assignmentId:f.descriptor.assignmentPlan.assignmentId,kind:'metadata',packetIndex:0,metadataHash:null}));await auth.updateUser('B',{disabled:false});
  await db.doc('workspaces/w/clientProfiles/B').update({trainerId:'C'});await assert.rejects(run());assert.equal((await resolve()).outcome,'applied');await full();
 });
 it('assignment-first and withdrawal-first preserve the existing artifact refusal and workspace fence',async()=>{
  const p=await clientRevocationOperation(db,'A',{action:'prepare-client-revocation',workspaceId:'w',clientUid:'B'});await run();
  await assert.rejects(clientRevocationOperation(db,'A',{action:'revoke-client',workspaceId:'w',idempotencyKey:`or1-${RESOLUTION_GENERATION}-withdraw-client`,revocation:p.revocationPreparation}),/assignment-artifacts/);
 });
 it('withdrawal-first never consumes the assignment key or creates any child',async()=>{
  const p=await clientRevocationOperation(db,'A',{action:'prepare-client-revocation',workspaceId:'w',clientUid:'B'});await clientRevocationOperation(db,'A',{action:'revoke-client',workspaceId:'w',idempotencyKey:`or1-${RESOLUTION_GENERATION}-withdraw-client`,revocation:p.revocationPreparation});await assert.rejects(run(),/unauthorized/);assert.equal((await db.doc(base()).get()).exists,false);
 });
 it('actual freshly verified anonymous token cannot read an existing full-plan copy',async()=>{
  const app=initializeApp({projectId:SPIKE_PROJECT_ID,apiKey:'demo-key',appId:'m7-pr2b-anonymous'},'m7-pr2b-anonymous');
  const a=clientAuth(app);connectAuthEmulator(a,`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`,{disableWarnings:true});
  const clientDb=getFirestore(app),[host,port]=process.env.FIRESTORE_EMULATOR_HOST!.split(':');connectFirestoreEmulator(clientDb,host!,Number(port));
  try {
   const credential=await signInAnonymously(a),uid=credential.user.uid;
   await auth.updateUser(uid,{email:`${uid}@example.invalid`,emailVerified:true});
   const token=await getIdTokenResult(credential.user,true);
   assert.equal(token.signInProvider,'anonymous');assert.equal(token.claims.email_verified,true);
   const d={...f.descriptor,assignmentPlan:{...f.descriptor.assignmentPlan,clientUid:uid}};
   const batch=db.batch();batch.create(db.doc(`users/${uid}`),{schemaVersion:1,accountStatus:'active'});batch.create(db.doc(`workspaces/w/memberships/${uid}`),{schemaVersion:1,workspaceId:'w',userId:uid,role:'client',status:'active'});
   for(const [path,value]of materializePlan(d,f.version,'A')){const stored={...value};for(const k of ['scheduledInstant','accessExpiresAt'])if(`${k}Millis` in stored){stored[k]=Timestamp.fromMillis(stored[`${k}Millis`]);delete stored[`${k}Millis`];}batch.create(db.doc(path),stored);}await batch.commit();
   const parent = `users/${uid}/workspaces/w/assignedPrograms`;
   const root = `${parent}/${d.assignmentPlan.assignmentId}`;
   const denied = {code: 'permission-denied'};
   await assert.rejects(getDocsFromServer(collection(clientDb, parent)), denied);
   const paths = [...materializePlan(d,f.version,'A').keys()].filter(path => path === root || path.startsWith(root + '/'));
   assert.equal(paths.length, 21);
   for (const path of paths) await assert.rejects(getDocFromServer(doc(clientDb, path)), denied);
   console.log('M7P2B_ANONYMOUS_RULES ' + JSON.stringify({freshOfficialSdkToken:true, provider:token.signInProvider,
    emailVerified:token.claims.email_verified, deniedDocumentGets:paths.length, deniedHeaderLists:1}));
  }finally{await terminate(clientDb);await deleteApp(app);}
 });
 it('official password SDK reads both complete assignment formats and rejects ineligible client sessions', async () => {
  const app = initializeApp({projectId:SPIKE_PROJECT_ID,apiKey:'demo-key',appId:'m7-pr2b-password'}, 'm7-pr2b-password');
  const identity = clientAuth(app);
  connectAuthEmulator(identity, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, {disableWarnings:true});
  const clientDb = getFirestore(app), [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(':');
  connectFirestoreEmulator(clientDb, host!, Number(port));
  try {
   const password = randomUUID(), email = (await auth.getUser('B')).email!;
   await auth.updateUser('B', {password});
   const credential = await signInWithEmailAndPassword(identity, email, password);
   assert.equal((await getIdTokenResult(credential.user,true)).signInProvider, 'password');
   assert.equal((await run()).status, 'plan-created');
   const old = assignmentRulesFixture();
   old.descriptor.assignment.assignmentId = '00000000-0000-4000-8000-000000000099';
   const oldGraph = materializeAssignment(old.descriptor, old.version, old.uid);
   const batch = db.batch();
   for (const [path, value] of assignmentStoredDocuments(oldGraph)) batch.create(db.doc(path), value);
   await batch.commit();
   const headers = collection(clientDb,'users/B/workspaces/w/assignedPrograms');
   assert.equal((await getDocsFromServer(headers)).size, 2);
   const readCopy = async (paths: Iterable<string>) => {
    const copy = new Map<string, any>();
    for (const path of paths) {
     if (!path.startsWith(headers.path + '/')) continue;
     const snapshot = await getDocFromServer(doc(clientDb,path));
     assert.ok(snapshot.exists());
     const data = snapshot.data();
     for (const key of ['scheduledInstant', 'accessExpiresAt']) {
      if (!(key in data)) continue;
      assert.ok(data[key] instanceof ClientTimestamp);
      assert.equal(data[key].nanoseconds % 1000000, 0);
      data[`${key}Millis`] = data[key].toMillis();
      delete data[key];
     }
     copy.set(path, data);
    }
    return copy;
   };
   assert.ok(validateClientAssignmentDocuments('B','w',old.descriptor.assignment.assignmentId,await readCopy(oldGraph.keys())));
   assert.ok(validatePlanGraph('B','w',f.descriptor.assignmentPlan.assignmentId,
    await readCopy(materializePlan(f.descriptor,f.version,'A').keys())));
   await auth.updateUser('B',{emailVerified:false});
   assert.equal((await getIdTokenResult(credential.user,true)).claims.email_verified,false);
   await assert.rejects(getDocsFromServer(headers), {code:'permission-denied'});
   await assert.rejects(getDocFromServer(doc(clientDb,base() + '/snapshots/content')), {code:'permission-denied'});
   await signOut(identity);
   await auth.updateUser('B',{disabled:true});
   await assert.rejects(signInWithEmailAndPassword(identity,email,password), {code:'auth/user-disabled'});
  } finally {
   await terminate(clientDb);
   await deleteApp(app);
  }
 });
 it('measures integrated 24-write commit and complete eight-call request graph under unchanged caps',async()=>{
  const sdk=db as any,request=sdk.request,stream=sdk.requestStream;let reads=0,writes=0,commitBytes=0;
  const proto=require('@google-cloud/firestore').protos.google.firestore.v1.CommitRequest;
  sdk.requestStream=function(method:string,b:boolean,r:any,...args:any[]){if(method==='batchGetDocuments')reads+=r.documents.length;return stream.call(this,method,b,r,...args);};
  sdk.request=function(method:string,r:any,...args:any[]){if(method==='commit' && r.writes.some((w:any)=>w.update?.name.includes('/snapshots/content'))){writes=r.writes.length;commitBytes=proto.encode(proto.fromObject(r)).finish().length;}return request.call(this,method,r,...args);};
  let writerReads=0,readBytes=0,calls=0;const latencies:number[]=[];
  const packetMaxima: Record<string,number> = {metadata:0, items:0, final:0};
  try {
   await run();writerReads=reads;assert.equal(writes,24);assert.equal(writerReads,17);assert.ok(commitBytes<=524288);reads=0;
   for(let sample=0;sample<3;sample++) {
    const assembly=new PacketAssembly('B','w',f.descriptor.assignmentPlan.assignmentId),began=performance.now();let digest=null,total=8;
    for(let i=0;i<total;i++){const started=performance.now(),p=await read('assignment-packet',{assignmentId:f.descriptor.assignmentPlan.assignmentId,kind:i===0?'metadata':i===total-1?'final':'items',packetIndex:i,metadataHash:digest}),body=JSON.stringify({result:p});const packetBytes = Buffer.byteLength(body);assert.ok(packetBytes<=65536);packetMaxima[p.kind] = Math.max(packetMaxima[p.kind]!, packetBytes);assembly.accept(body,started,performance.now());digest=p.binding.metadataHash;total=p.totalPackets;if(sample===0){calls++;readBytes+=Buffer.byteLength(body);}}
    assert.equal(assembly.result(performance.now()).size,21);latencies.push(performance.now()-began);
   }
  }finally{sdk.request=request;sdk.requestStream=stream;}
  assert.equal(calls,8);assert.equal(reads,3*248);
  console.log('M7P2B_ACTUAL '+JSON.stringify({writes,commitBytes,writerReads,detailCalls:calls,detailReads:reads/3,packetMaxima,cumulativeBytes:readBytes,loopbackOperationLatencyMillis:latencies}));
 });
});
