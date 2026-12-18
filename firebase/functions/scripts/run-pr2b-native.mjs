// Local, create-only native recovery verification. Product issuance stays disabled.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { open, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';

const runCommand = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cli = join(repo, 'firebase/functions/node_modules/firebase-tools/lib/bin/firebase.js');
const directory = process.env.TF_M7_PR2B_NATIVE_ROOT;
const project = 'demo-tillfailure-m3';
const ports = {auth:56799, firestore:56780, functions:56701, storage:56719, hub:56700, logging:56720};
assert.ok(process.version.startsWith('v22.'));
assert.ok(directory && dirname(resolve(directory)) === join(repo, '.firebase') && /^m7-pr2b-native-[a-f0-9]{8}$/.test(directory.split('/').at(-1)));
const root = resolve(directory);
const json = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n', {flag:'wx', mode:0o600});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const common = {cwd:repo, maxBuffer:16*1024*1024};
const config = join(root, 'firebase.json');
const firebaseArgs = ['--project', project, '--config', config];

if (process.argv[2] === 'start') {
 for (const port of Object.values(ports)) {
  await new Promise((ok, no) => { const s=createServer(); s.once('error',no); s.listen(port,'127.0.0.1',()=>s.close(ok)); });
 }
 await mkdir(root);
 const prefix = 'm7p2br' + root.slice(-8);
 await json(join(root, 'run.json'), {prefix, password:randomBytes(16).toString('hex')});
 for (const name of ['firestore.rules','firestore.indexes.json','storage.rules']) {
  await writeFile(join(root,name), await readFile(join(repo,'firebase',name)), {flag:'wx'});
 }
 await json(config, {functions:{source:'../../firebase/functions',runtime:'nodejs22'},
  firestore:{rules:'firestore.rules',indexes:'firestore.indexes.json'}, storage:{rules:'storage.rules'},
  emulators:{...Object.fromEntries(Object.entries(ports).map(([service,port])=>[service,{host:'127.0.0.1',port}])),ui:{enabled:false}}});
 const child = spawn(process.execPath,[cli,'emulators:start',...firebaseArgs,'--only','auth,firestore,functions,storage'],
  {cwd:repo,stdio:'inherit',env:{...process.env,PATH:dirname(process.execPath)+':'+process.env.PATH,TF_RESOLUTION_PROVENANCE_ID:prefix}});
 process.on('SIGINT',()=>child.kill('SIGINT'));
 process.on('SIGTERM',()=>child.kill('SIGINT'));
 child.on('exit',code=>process.exit(code ?? 1));
} else {
 assert.equal(process.argv[2], 'verify');
 const {prefix,password} = JSON.parse(await readFile(join(root,'run.json'),'utf8'));
 assert.equal(prefix,'m7p2br'+root.slice(-8));
 process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:'+ports.firestore;
 process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:'+ports.auth;
 process.env.GCLOUD_PROJECT = project;
 const {getAuth} = await import('firebase-admin/auth');
 const {Timestamp} = await import('firebase-admin/firestore');
 const {emulatorFirestore} = await import('../lib/src/environment.js');
 const {createAssignmentFixture,attestIndependentAssignmentFixture} = await import('../lib/test/assignment-pr1b-fixture.js');
 const {planFixture} = await import('../lib/test/assignment-plan-fixture.js');
 const {publicationContentHash,publicationDraftHash,publicationDraft} = await import('../lib/src/program-publication-contract.js');
 const {programPlanAssignmentOperation,PLAN_ISSUANCE_ENABLED} = await import('../lib/src/program-plan-assignments.js');
 const {planBinding,materializePlan,validatePlanGraph} = await import('../lib/src/assignment-plan-feasibility.js');
 const {assignmentDocumentDto} = await import('../lib/src/program-assignments.js');
 assert.equal(PLAN_ISSUANCE_ENABLED,false);
 const db = emulatorFirestore();
 const focused = process.argv[3] === '--android-proof-write-failure';
 assert.equal(process.argv.length, focused ? 4 : 3);
 const modes = focused ? ['failure'] : ['applied','fenced','conflict','proof'];
 const platforms = focused ? ['android'] : ['android','ios'];
 assert.equal((await db.listCollections()).length,0);
 assert.equal((await getAuth().listUsers(1)).users.length,0);
 const adb = join(process.env.HOME,'Library/Android/sdk/platform-tools/adb');
 const serial = 'emulator-5560';
 const ios = process.env.TF_M7_PR2B_IOS;
 const avd = (await runCommand(adb,['-s',serial,'emu','avd','name'],common)).stdout.split(/\r?\n/)[0];
 assert.equal(avd, focused ? 'TillFailure_M7PR2b_API_34_Layout_' + root.slice(-8) : 'TillFailure_M7PR2b_API_34');
 if (!focused) {
  assert.match(ios ?? '',/^[0-9A-F-]{36}$/);
  const sims = JSON.parse((await runCommand('xcrun',['simctl','list','devices','--json'],common)).stdout);
  assert.ok(Object.values(sims.devices).flat().some(device=>device.udid===ios && device.name==='TillFailure M7 PR2b 20261118' && device.state==='Booted'));
 }
 const androidBundle = 'com.delminiusapps.tillfailure.shared.test';
 const iosBundle = 'com.delminiusapps.tillfailure.TillFailure';
 const checkpointFiles = async rootDir => {
  const hashes = {};
  async function walk(relative='') {
   for (const file of await readdir(join(rootDir,relative),{withFileTypes:true})) {
    const path = join(relative,file.name);
    if (file.isDirectory()) await walk(path);
    else if (file.isFile()) hashes[path] = sha256(await readFile(join(rootDir,path)));
   }
  }
  await walk();
  assert.ok(Object.keys(hashes).length);
  return hashes;
 };
 const backendExport = async (caseDir, label) => {
  const target = join(caseDir,label);
  await runCommand(process.execPath,[cli,'emulators:export',target,...firebaseArgs],common);
  const meta = JSON.parse(await readFile(join(target,'firebase-export-metadata.json'),'utf8'));
  assert.ok(['firestore','auth','storage'].every(service=>Object.hasOwn(meta,service)));
  const hashes = await checkpointFiles(target);
  assert.deepEqual(await checkpointFiles(target),hashes);
  await json(target+'.sha256.json',hashes);
 };

 for (const platform of platforms) for (const mode of modes) {
  const uid = prefix+'_'+platform+'_'+mode, client = uid+'_client', workspace = uid+'_ws';
  const fixture = await createAssignmentFixture(db,uid,client,workspace,1,false,password);
  const sample = planFixture(3,12,'A',false).version;
  const {schemaVersion,versionId,versionNumber,draftRevision,draftHash,contentHash,publishedAtMillis,...planContent} = sample;
  const content = {...planContent,ownerUid:uid,workspaceId:workspace,title:'Full program recovery'};
  const version = {...content,schemaVersion:1,versionId:fixture.version.versionId,versionNumber:1,draftRevision:1,
   draftHash:publicationDraftHash(publicationDraft(content)),contentHash:publicationContentHash(content),
   publishedAt:Timestamp.fromMillis(fixture.version.publishedAtMillis)};
  // The fixture's initial one-workout template has a different v1 ID. Create the full-plan v2
  // as a separate source document with a new template ID.
  const fullTemplate = '00000000-0000-4000-8000-000000000099';
  const full = {...content,templateId:fullTemplate};
  const template = db.doc(`workspaces/${workspace}/programTemplates/${fullTemplate}`);
  await template.collection('versions').doc(version.versionId).create({...version,templateId:fullTemplate,
   draftHash:publicationDraftHash(publicationDraft(full)),contentHash:publicationContentHash(full)});
  const draft = publicationDraft(full);
  await template.create({schemaVersion:2,policyVersion:1,workspaceId:workspace,templateId:fullTemplate,ownerUid:uid,
   title:draft.title,description:draft.description,workouts:draft.workouts,revision:2,versionCount:1,currentVersionId:version.versionId,
   createdAt:version.publishedAt,updatedAt:version.publishedAt});
 }
 await attestIndependentAssignmentFixture(db,prefix,join(root,'coverage'));
 await backendExport(root,'initial-export');

 const checkpoint = async (platform, uid, output, label) => {
  if (platform === 'android') {
   const tar = ['-s',serial,'exec-out','run-as',androidBundle,'tar','cf','-',`no_backup/${uid}`];
   const one = (await runCommand(adb,tar,{...common,encoding:'buffer'})).stdout;
   const two = (await runCommand(adb,tar,{...common,encoding:'buffer'})).stdout;
   assert.ok(one.length>1024 && one.equals(two));
   const path = join(output,label+'.tar');
   await writeFile(path,one,{flag:'wx',mode:0o600});
   assert.equal(sha256(await readFile(path)),sha256(one));
   await json(path+'.sha256.json',{sha256:sha256(one)});
  } else {
   const data = (await runCommand('xcrun',['simctl','get_app_container',ios,iosBundle,'data'],common)).stdout.trim();
   const partition = join(data,'Library/Application Support',uid);
   const hashes = await checkpointFiles(partition);
   for (const [relative,hash] of Object.entries(hashes)) {
    const bytes = await readFile(join(partition,relative));
    assert.equal(sha256(bytes),hash);
    const path = join(output,label,relative);
    await mkdir(dirname(path),{recursive:true});
    await writeFile(path,bytes,{flag:'wx',mode:0o600});
    assert.equal(sha256(await readFile(path)),hash);
   }
   assert.deepEqual(await checkpointFiles(partition),hashes);
   await json(join(output,label+'.sha256.json'),hashes);
  }
 };

 const phaseRun = async (platform, mode, phase, output, binding) => {
  const uid = prefix+'_'+platform+'_'+mode;
  const logPath = join(output,phase+'.log');
  const log = await open(logPath,'wx',0o600);
  let processHandle, instrument;
  if (platform === 'android') {
   processHandle = spawn(adb,['-s',serial,'logcat','-v','brief','-T','1','System.out:I','AndroidRuntime:E','*:S'],{stdio:['ignore',log.fd,log.fd]});
   const instrumentation = await open(join(output,phase+'-instrumentation.log'),'wx',0o600);
   instrument = spawn(adb,['-s',serial,'shell','am','instrument','-w','-r','-e','class',
    'com.delminiusapps.tillfailure.firebase.AndroidProgramAssignmentsTest#fullPlanRecoveryAcrossProcessRestart',
    '-e','m7p2bPrefix',prefix,'-e','m7p2bMode',mode,'-e','m7p2bPhase',phase,'-e','m7p2bPassword',password,
    androidBundle+'/androidx.test.runner.AndroidJUnitRunner'],{stdio:['ignore',instrumentation.fd,instrumentation.fd]});
   await instrumentation.close();
  } else {
   processHandle = spawn('xcrun',['simctl','launch','--console',ios,iosBundle],{stdio:['ignore',log.fd,log.fd],
    env:{...process.env,SIMCTL_CHILD_TF_M7P2B_PHASE:phase,SIMCTL_CHILD_TF_M7P2B_MODE:mode,
     SIMCTL_CHILD_TF_M7P2B_PREFIX:prefix,SIMCTL_CHILD_TF_M7P2B_PASSWORD:password,
     SIMCTL_CHILD_TF_AUTH_EMULATOR_PORT:String(ports.auth),SIMCTL_CHILD_TF_FIRESTORE_EMULATOR_PORT:String(ports.firestore),
     SIMCTL_CHILD_TF_FUNCTIONS_EMULATOR_PORT:String(ports.functions)}});
  }
  await log.close();
  const marker = 'M7P2B_'+platform.toUpperCase()+'_'+({stage:'STAGED',proof:'PROOF_DURABLE',failure:'PROOF_WRITE_FAILED_BYTES',resume:'RESUMED'}[phase]);
  const deadline = Date.now()+110000;
  let content;
  do {
   assert.ok(Date.now()<deadline && processHandle.exitCode===null && (!instrument || instrument.exitCode===null), `${platform} ${mode} ${phase} did not reach checkpoint`);
   await pause(250);
   content = await readFile(logPath,'utf8');
  } while (!content.includes(marker));

  if (phase === 'stage') {
   binding = JSON.parse(content.match(/M7P2B_BINDING (\{[^\n]+\})/)?.[1] ?? 'null');
   assert.equal(binding?.descriptor?.assignmentPlan?.clientUid,uid+'_client');
   assert.equal(binding?.descriptor?.workspaceId,uid+'_ws');
  }
  await checkpoint(platform,uid,output,phase+'-native');
  await backendExport(output,phase+'-server-export');
  if (phase === 'stage' && mode !== 'fenced') {
   const d = binding.descriptor;
   const result = await programPlanAssignmentOperation(db,uid,d,Date.now,undefined,true);
   assert.equal(result.status,mode==='conflict'?'plan-copy-conflict':'plan-created');
   await backendExport(output,'staged-writer-export');
  }
  if (phase === 'resume') {
   const d = binding.descriptor, a=d.assignmentPlan, ref=planBinding(uid,d);
   const receipt = (await db.doc('lifecycleCommands/'+ref.id).get()).data();
   assert.equal(receipt?.requestHash,ref.hash);
   assert.equal((await db.doc('assignmentCommands/'+ref.id).get()).exists,false);
   const ownRoot = `users/${a.clientUid}/workspaces/${d.workspaceId}/assignedPrograms/${a.assignmentId}`;
   if (mode==='applied' || mode==='proof' || mode==='failure') {
    assert.equal(receipt.result.status,'plan-created');
    const version = (await db.doc(`workspaces/${d.workspaceId}/programTemplates/${a.templateId}/versions/${a.versionId}`).get()).data();
    const dto = {...version,publishedAtMillis:version.publishedAt.toMillis()};
    delete dto.publishedAt;
    const docs = new Map();
    for (const path of materializePlan(d,dto,uid).keys()) {
     const found = await db.doc(path).get(); assert.ok(found.exists);
     if (path.startsWith('users/')) docs.set(path,assignmentDocumentDto(found.data()));
    }
    assert.ok(validatePlanGraph(a.clientUid,d.workspaceId,a.assignmentId,docs));
   } else {
    if (mode==='fenced') {
     assert.equal(receipt.outcome,'not-applied-fenced');
     await assert.rejects(programPlanAssignmentOperation(db,uid,d,Date.now,undefined,true),/outcome-unavailable/);
    } else assert.equal(receipt.result.status,'plan-copy-conflict');
    assert.equal((await db.doc(ownRoot).get()).exists,false);
   }
  }
  await checkpoint(platform,uid,output,phase+'-native-before-stop');
  if (platform==='android') {
   if (phase==='resume') {
    await runCommand(adb,['-s',serial,'shell','run-as',androidBundle,'touch',`no_backup/${uid}/resume-verified`],common);
    const exitDeadline=Date.now()+20000;
    while (instrument.exitCode===null && instrument.signalCode===null && Date.now()<exitDeadline) await pause(100);
    assert.equal(instrument.exitCode,0,'Android resume instrumentation must exit normally after checkpoint acknowledgment');
    const result=await readFile(join(output,phase+'-instrumentation.log'),'utf8');
    assert.match(result,/OK \(1 test\)/);
    assert.match(result,/INSTRUMENTATION_CODE: -1/);
   } else await runCommand(adb,['-s',serial,'shell','am','force-stop',androidBundle],common);
   processHandle.kill();
  } else await runCommand('xcrun',['simctl','terminate',ios,iosBundle],common);
  console.log(`${platform} ${mode} ${phase} checkpoints verified before process stop${platform==='android' && phase==='resume' ? '; instrumentation completed OK (1 test)' : ''}`);
  return binding;
 };
 try {
  for (const mode of modes) for (const platform of platforms) {
   const output=join(root,platform+'-'+mode);
   await mkdir(output);
   const binding=await phaseRun(platform,mode,'stage',output);
   if (mode==='proof') await phaseRun(platform,mode,'proof',output,binding);
   if (mode==='failure') await phaseRun(platform,mode,'failure',output,binding);
   await phaseRun(platform,mode,'resume',output,binding);
  }
 } finally {
  await backendExport(root,'final-export');
 }
}
