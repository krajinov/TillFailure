import assert from 'node:assert/strict';
import { before,after,beforeEach,it } from 'node:test';
import { readFile } from 'node:fs/promises';
import { initializeTestEnvironment,assertFails,assertSucceeds,RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection,doc,getDoc,getDocs,setDoc,deleteDoc,query,orderBy,limit,Timestamp,where } from 'firebase/firestore';
import { planFixture } from './assignment-plan-fixture.js';
import { materializePlan,planHash,validatePlanGraph } from '../src/assignment-plan-feasibility.js';
import { assignmentRulesFixture } from './assignment-pr1a-fixture.js';
import { materializeAssignment } from '../src/assignment-feasibility-contract.js';
let env:RulesTestEnvironment,f:ReturnType<typeof planFixture>,base:string;
before(async()=>{env=await initializeTestEnvironment({projectId:'demo-tillfailure-m7-pr2b-rules',firestore:{rules:await readFile('../firestore.rules','utf8'),host:'127.0.0.1',port:Number(process.env.FIRESTORE_EMULATOR_HOST!.split(':')[1])}});});
after(async()=>{await env?.cleanup();});
beforeEach(async()=>{
 await env.clearFirestore();f=planFixture();const now=Date.now(),a=f.descriptor.assignmentPlan;
 a.preparedAtMillis=now;for(let n=0;n<a.occurrences.length;n++)a.occurrences[n].scheduledInstantMillis=now+3600000*(n+1);a.accessExpiresAtMillis=a.occurrences.at(-1).scheduledInstantMillis+86400000;a.planHash=planHash(a.occurrences);
 base=`users/B/workspaces/w/assignedPrograms/${a.assignmentId}`;
 await env.withSecurityRulesDisabled(async c=>{
  const db=c.firestore();for(const [uid,role]of [['A','trainer'],['B','client'],['C','client']]){await setDoc(doc(db,`users/${uid}`),{schemaVersion:1,accountStatus:'active'});await setDoc(doc(db,`workspaces/w/memberships/${uid}`),{schemaVersion:1,workspaceId:'w',userId:uid,status:'active',role});}
  await setDoc(doc(db,'workspaces/w'),{schemaVersion:1,status:'active'});
  for(const [p,v]of materializePlan(f.descriptor,f.version,'A')){const d={...v};for(const k of ['scheduledInstant','accessExpiresAt'])if(`${k}Millis` in d){d[k]=Timestamp.fromMillis(d[`${k}Millis`]);delete d[`${k}Millis`];}await setDoc(doc(db,p),d);}
 });
});
it('installed Rules read every full-plan child with own server paths, never trainer/source/cross-account access or mobile writes',async()=>{
 const own=passwordClient(),actual=new Map<string,any>();
 for(const [p]of materializePlan(f.descriptor,f.version,'A')){
  if(p.startsWith(base)){const d=(await assertSucceeds(getDoc(doc(own,p)))).data()!;for(const k of ['scheduledInstant','accessExpiresAt'])if(d[k]){d[`${k}Millis`]=d[k].toMillis();delete d[k];}actual.set(p,d);}
  for(const uid of ['A','B','C']){const db=env.authenticatedContext(uid,{email_verified:true}).firestore();await assertFails(setDoc(doc(db,p),{corrupt:true}));await assertFails(deleteDoc(doc(db,p)));if(uid!=='B' || !p.startsWith(base))await assertFails(getDoc(doc(db,p)));}
 }
 assert.ok(validatePlanGraph('B','w',f.descriptor.assignmentPlan.assignmentId,actual));assert.equal(actual.size,21);
 await assertFails(getDoc(doc(own,`workspaces/w/programTemplates/${f.version.templateId}/versions/${f.version.versionId}`)));
 await assertFails(getDoc(doc(own,base+'/arbitrary/child')));
});
function passwordClient(uid = 'B', verified = true) {
 return env.authenticatedContext(uid, {email_verified: verified, firebase: {sign_in_provider: 'password'}}).firestore();
}

function headers(db: ReturnType<typeof passwordClient>, uid = 'B', workspace = 'w') {
 return query(collection(db, `users/${uid}/workspaces/${workspace}/assignedPrograms`), orderBy('__name__'), limit(6));
}

async function denyAssignment(db: ReturnType<typeof passwordClient>, root = base) {
 await assertFails(getDoc(doc(db, root)));
 await assertFails(getDocs(query(collection(db, root.slice(0, root.lastIndexOf('/'))), limit(6))));
 for (const path of materializePlan(f.descriptor, f.version, 'A').keys()) {
  if (path.startsWith(base + '/')) await assertFails(getDoc(doc(db, root + path.slice(base.length))));
 }
}

it('eligible password clients discover and read complete old and new assignments', async () => {
 const old = assignmentRulesFixture();
 old.descriptor.assignment.assignmentId = '00000000-0000-4000-8000-000000000099';
 const oldGraph = materializeAssignment(old.descriptor, old.version, 'A');
 await env.withSecurityRulesDisabled(async c => {
  for (const [path, value] of oldGraph) {
   const stored = {...value};
   for (const key of ['scheduledInstant', 'accessExpiresAt']) {
    if (`${key}Millis` in stored) {
     stored[key] = Timestamp.fromMillis(stored[`${key}Millis`]);
     delete stored[`${key}Millis`];
    }
   }
   await setDoc(doc(c.firestore(), path), stored);
  }
 });
 const own = passwordClient();
 assert.equal((await assertSucceeds(getDocs(headers(own)))).size, 2);
 for (const path of [...oldGraph.keys(), ...materializePlan(f.descriptor, f.version, 'A').keys()]) {
  if (path.startsWith('users/')) assert.ok((await assertSucceeds(getDoc(doc(own, path)))).exists());
 }
 await env.withSecurityRulesDisabled(c => setDoc(doc(c.firestore(), base), {lifecycleState: 'terminal', accessStatus: 'revoked'}, {merge: true}));
 await assertSucceeds(getDoc(doc(own, base)));
 assert.equal((await assertSucceeds(getDocs(headers(own)))).size, 2);
 await assertFails(getDoc(doc(own, base + '/snapshots/content')));
});

it('anonymous, missing and malformed provider claims cannot read any assignment path', async () => {
 for (const firebase of [
  {sign_in_provider: 'anonymous'}, {}, {sign_in_provider: ''}, {sign_in_provider: null},
  {sign_in_provider: false}, {sign_in_provider: 5}, {sign_in_provider: ['password']},
  {sign_in_provider: {name: 'password'}}, null, 'password', ['password'],
 ]) {
  const context = env.authenticatedContext('B', {email_verified: true, firebase} as Parameters<typeof env.authenticatedContext>[1]);
  await denyAssignment(context.firestore());
 }
 const anonymous = env.authenticatedContext('B', {email_verified: true, firebase: {sign_in_provider: 'anonymous'}}).firestore();
 const paths = [
  base + '/snapshots/content/workouts',
  ...f.version.workouts.map((workout: {id: string}) => base + '/snapshots/content/workouts/' + workout.id + '/exercises'),
  base + '/plannedWorkouts',
 ];
 for (const path of paths) {
  const q = query(collection(anonymous, path), where('clientId', '==', 'B'), where('workspaceId', '==', 'w'),
   where('assignmentId', '==', f.descriptor.assignmentPlan.assignmentId), where('snapshotId', '==', 'content'));
  await assertFails(getDocs(q));
 }
});

it('other identity, workspace, verification and authority gates still deny access', async () => {
 await denyAssignment(env.unauthenticatedContext().firestore());
 await denyAssignment(passwordClient('B', false));
 await denyAssignment(passwordClient('C'));
 await denyAssignment(passwordClient(), base.replace('/w/', '/foreign/'));
 await env.withSecurityRulesDisabled(c => setDoc(doc(c.firestore(), 'users/B'), {accountStatus: 'disabled'}, {merge: true}));
 await denyAssignment(passwordClient());
 await env.withSecurityRulesDisabled(async c => {
  await setDoc(doc(c.firestore(), 'users/B'), {accountStatus: 'active'}, {merge: true});
  await setDoc(doc(c.firestore(), 'workspaces/w/memberships/B'), {status: 'revoked'}, {merge: true});
 });
 await denyAssignment(passwordClient());
});
