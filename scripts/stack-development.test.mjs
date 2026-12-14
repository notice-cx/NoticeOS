import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { developmentOverride, assertDevelopmentComposition, assertPreserved, developStack, main } from './stack-development.mjs';
import { ContainerRefusal, DEPENDENCY_MISMATCH, DEPENDENCY_PATHS, dependencyDescription, developmentDependencies, prepareDevelopmentWorkerConfigs } from '../deploy/compose/development.mjs';

const image='sha256:'+'a'.repeat(64);const other='sha256:'+'b'.repeat(64);
function source() {
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'noticeos-stack-development-')));
 for(const file of ['package.json',...DEPENDENCY_PATHS.slice(1).map(p=>p.replace(/node_modules$/u,'package.json'))]) {
  fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),JSON.stringify({name:file,dependencies:{synthetic:'1.0.0'}}));
 }
 fs.writeFileSync(path.join(root,'pnpm-lock.yaml'),'synthetic\n');fs.writeFileSync(path.join(root,'pnpm-workspace.yaml'),'synthetic\n');
 return {root,close:()=>fs.rmSync(root,{recursive:true,force:true})};
}
function options(f) {return {project:'synthetic-dev',stateSource:'/synthetic/state',dependencyFile:path.join(f.root,'dependency.json')};}
test('directory mounts include atomic saves while Linux dependency volumes shadow host modules',()=>{
 const f=source();try {
  const value=developmentOverride(f.root,image,options(f));const app=value.services.noticeos;
  assert.equal(app.environment.NOTICEOS_CONTAINER_MODE,'development');assert.equal(app.labels['cx.noticeos.checkout'],f.root);
  assert.deepEqual(app.volumes.filter(m=>m.source===f.root).map(m=>m.target),['/source','/opt/noticeos']);
  assert.ok(app.volumes.filter(m=>m.source===f.root).every(m=>m.read_only && !m.bind.create_host_path));
  assert.equal(app.volumes.filter(m=>m.type==='volume').length,6);
  assert.ok(app.volumes.filter(m=>m.type==='volume').every(m=>m.read_only && value.volumes[m.source].labels['cx.noticeos.dependency-image']===image));
  assert.ok(!app.volumes.some(m=>m.type==='bind' && m.target.endsWith('package.json')));
  assert.throws(()=>developmentOverride('relative',image,options(f)));assert.throws(()=>developmentOverride(f.root,'mutable:tag',options(f)));
 }finally{f.close();}
});
test('dependency changes refuse, but script-only package edits do not require reinstalling',()=>{
 const f=source();try {
  const record=path.join(f.root,'dependency.json');fs.writeFileSync(record,JSON.stringify(dependencyDescription(f.root)));
  assert.ok(developmentDependencies({source:f.root,metadataFile:record}));
  const pkg=JSON.parse(fs.readFileSync(path.join(f.root,'package.json')));pkg.scripts={dev:'new script'};fs.writeFileSync(path.join(f.root,'package.json'),JSON.stringify(pkg));
  assert.ok(developmentDependencies({source:f.root,metadataFile:record}));
  pkg.dependencies.synthetic='2.0.0';fs.writeFileSync(path.join(f.root,'package.json'),JSON.stringify(pkg));
  assert.throws(()=>developmentDependencies({source:f.root,metadataFile:record}), ContainerRefusal);
  pkg.dependencies.synthetic='1.0.0';fs.writeFileSync(path.join(f.root,'package.json'),JSON.stringify(pkg));
  fs.writeFileSync(path.join(f.root,'pnpm-lock.yaml'),'changed');assert.throws(()=>developmentDependencies({source:f.root,metadataFile:record}),/packages changed since this image was built; pnpm os:dev builds a matching one/);
 }finally{f.close();}
});
test('mounted dependency patches are verified by their bytes', t => {
  const fixture = source();
  t.after(fixture.close);
  const patches = path.join(fixture.root, 'patches');
  fs.mkdirSync(patches);
  const patch = path.join(patches, 'fixture.patch');
  fs.writeFileSync(patch, 'original patch');
  const metadataFile = path.join(fixture.root, 'dependency.json');
  fs.writeFileSync(metadataFile, JSON.stringify(dependencyDescription(fixture.root)));
  fs.utimesSync(patch, 1, 1);
  assert.ok(developmentDependencies({ source: fixture.root, metadataFile }));
  fs.writeFileSync(patch, 'modified patch');
  fs.utimesSync(patch, 1, 1);
  assert.throws(() => developmentDependencies({ source: fixture.root, metadataFile }));
});
test('generated Worker configs point to live code and follow atomic secret-file replacement by a link',()=>{
 const f=source();try {
  for(const dir of ['apps/tower','workers/ingest']) fs.writeFileSync(path.join(f.root,dir,'wrangler.jsonc'),JSON.stringify({main:'src/index.ts',hyperdrive:[{binding:'POSTGRES'}]}));
  const home=path.join(f.root,'state');fs.mkdirSync(path.join(home,'workers/ingest'),{recursive:true});
  const secret=path.join(home,'workers/ingest/.dev.vars');fs.writeFileSync(secret,'SYNTHETIC=first');
  const root=prepareDevelopmentWorkerConfigs({source:f.root,home});
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'apps/tower/wrangler.jsonc'))).main,path.join(f.root,'apps/tower/src/index.ts'));
  fs.writeFileSync(secret+'.new','SYNTHETIC=second');fs.renameSync(secret+'.new',secret);
  assert.equal(fs.readFileSync(path.join(root,'workers/ingest/.dev.vars'),'utf8'),'SYNTHETIC=second');
  assert.equal(prepareDevelopmentWorkerConfigs({source:f.root,home}),root);
 }finally{f.close();}
});
const firstMigration = '1'.repeat(64) + '  migrations/0001_baseline.sql';
const secondMigration = '2'.repeat(64) + '  migrations/0002_next.sql';
function fixture({failure=false,drift=false,appDrift=false,stale=[],failUps=[],applied=firstMigration,declaredImage=image}={}) {
 const f=source();const local=path.join(f.root,'.local');fs.mkdirSync(local);
 const migrations=path.join(f.root,'db/postgres/migrations');
 fs.mkdirSync(migrations,{recursive:true});
 fs.writeFileSync(path.join(migrations,'0001_baseline.sql'),'SELECT 1;');
 const file=path.join(local,'stack.json');const base=path.join(local,'compose.json');const envFile=path.join(local,'env');fs.writeFileSync(base,'{}');fs.writeFileSync(envFile,'');
 const selector={project:'synthetic-dev',files:[base],envFile,dockerHost:'unix:///synthetic.sock'};fs.writeFileSync(file,JSON.stringify(selector));
 const mounts=[{Type:'bind',Source:'/synthetic/state',Destination:'/state',RW:true}];
 const baseline={name:selector.project,networks:{installation:{name:'synthetic-network'}},services:{noticeos:{image:declaredImage,read_only:true,user:'1000:1000',environment:{},labels:{},networks:{installation:null},volumes:[{type:'bind',source:'/synthetic/state',target:'/state',bind:{create_host_path:false}}]},postgres:{image:other},dolt:{image:other},backup:{image:other}}};
 const inventory=new Map(['noticeos','postgres','dolt','backup'].map((s,i)=>[s,{Id:String(i+1).repeat(64),Image:s==='noticeos'?image:other,State:{Status:'running',Health:{Status:'healthy'}},Mounts:structuredClone(mounts),Config:{Labels:{'com.docker.compose.project':selector.project,'com.docker.compose.service':s,'org.opencontainers.image.revision':'a'.repeat(40)}}}]));
 const calls=[];let ups=0;let interrupted=false;
 const model=args=>{
  const value=structuredClone(baseline);
  const declaredSettings=fs.readFileSync(envFile,'utf8');
  const backupPath=/^NOTICEOS_BACKUP_OFFSITE_PARENT=(.+)$/mu.exec(declaredSettings)?.[1];
  if(backupPath) value.services.backup.volumes=[{type:'bind',source:backupPath,target:'/backup-offsite'}];
  const appPort=/^NOTICEOS_TOWER_PORT=(.+)$/mu.exec(declaredSettings)?.[1];
  if(appPort) value.services.noticeos.ports=[{published:appPort,target:5173}];
  const network=/^NOTICEOS_NETWORK=(.+)$/mu.exec(declaredSettings)?.[1];
  if(network) value.networks.installation.name=network;
  for(let i=0;i<args.length;i++) if(args[i]==='-f' && args[i+1]!==base) {
   const all=JSON.parse(fs.readFileSync(args[i+1],'utf8'));const overlay=all.services.noticeos;const app=value.services.noticeos;
   if (!overlay.volumes) { Object.assign(app, overlay); continue; }
   Object.assign(app,{...overlay,environment:{...app.environment,...overlay.environment},labels:{...app.labels,...overlay.labels},volumes:[...app.volumes.filter(m=>!overlay.volumes.some(next=>next.target===m.target)),...overlay.volumes]});value.volumes={...value.volumes,...all.volumes};
  }return value;
 };
 const run=async(command,args,opts)=>{
  calls.push({command,args});assert.equal(command,'docker');assert.ok(opts.timeoutMs<=130000);
  if(args[2]==='run' && args.includes('/bin/cat')) {
   return {code:0,stdout:args.at(-2)===other ? firstMigration+'\n'+secondMigration : firstMigration};
  }
  if(args[2]==='run') {
   const code=interrupted ? 1 : stale.includes(args.at(-3)) ? DEPENDENCY_MISMATCH : 0;
   interrupted=false;
   return {code,stdout:code ? '' : JSON.stringify({dependencies:dependencyDescription(f.root),freeBytes:1024**4}),stderr:'PRIVATE'};
  }
  if(args[2]==='image') {assert.equal(args[3],'inspect');return {code:0,stdout:JSON.stringify([{Id:args[4],Os:'linux',Architecture:'arm64',Config:{Labels:{'org.opencontainers.image.revision':'1'.repeat(40),'cx.noticeos.schema':'2'.repeat(64),'cx.noticeos.source':'3'.repeat(64)}}}])};}
  if(args[2]==='volume') {assert.equal(args[3],'ls');return {code:0,stdout:''};}
  if(args[2]==='inspect') return {code:0,stdout:JSON.stringify([...inventory.values()].filter(row=>row.Id===args[3]))};
  const start=args.indexOf('--env-file')+2;const step=args.slice(start);
  if(step[0]==='exec' && step.includes('psql')) {
   assert.match(step.join(' '),/SET default_transaction_read_only\s*=\s*on/u);
   const versions=step.at(-1).startsWith('SELECT version FROM noticeos_migrations.applied');
   return {code:0,stdout:(versions ? applied.split('\n').map((_,i)=>i+1).join('\n') : applied)+'\n'};
  }
  if(step[0]==='config') return {code:0,stdout:JSON.stringify(model(args))};
  if(step[0]==='ps') return {code:0,stdout:JSON.stringify([...inventory].map(([Service,row])=>({Project:selector.project,Service,ID:row.Id,State:row.State.Status,Health:row.State.Health.Status})))};
  assert.deepEqual(step,['up','--detach','--no-deps','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','90','noticeos']);
  ups++;const app=model(args).services.noticeos;const row=inventory.get('noticeos');row.Id=ups.toString(16).padStart(64,'e');row.Image=app.image;
  row.State={Status:'running',Health:{Status:failUps.includes(ups)?'unhealthy':'healthy'}};
  row.Mounts=app.volumes.map(m=>({Type:m.type,Source:m.type==='volume'?'/synthetic/volumes/'+m.source:m.source,Destination:m.target,RW:m.read_only!==true,...(m.type==='volume'?{Name:m.source}:{})}));
  if(drift===true && ups===1) inventory.get('postgres').Id='f'.repeat(64);
  if(drift==='backup' && ups===2) inventory.get('backup').Id='f'.repeat(64);
  if(appDrift && ups===1) row.Image='sha256:'+'f'.repeat(64);
  return {code:(failure && ups===1) || failUps.includes(ups)?1:0,stdout:'',stderr:'PRIVATE'};
 };
 return {...f,file,selector,run,calls,stale,migrations,out:{write(){}},upCount:()=>ups,
  interruptNextProbe:()=>{interrupted=true;},
  applyBackup(source){
   const row=inventory.get('backup');row.Id='b'.repeat(64);
   row.Mounts.push({Type:'bind',Source:source,Destination:'/backup-offsite',RW:true});
  },
  breakApp:()=>{inventory.get('noticeos').State.Health.Status='unhealthy';}};
}
test('a fallback declared by tag starts the exact image recorded before development', async () => {
 const f = fixture({ declaredImage: 'noticeos-local:fixture-release' });
 const options = { ...f, root:f.root, selectorFile:f.file };
 try {
  await developStack(options);
  const receipt = await developStack({ ...options, disable:true });
  assert.equal(receipt.after.noticeos.image,image);
  const selected = JSON.parse(fs.readFileSync(f.file,'utf8'));
  assert.equal(JSON.parse(fs.readFileSync(selected.files.at(-1),'utf8')).services.noticeos.image,image);
 } finally {f.close();}
});
test('an older fallback leaves the live app serving until a matching release is selected', async () => {
 const f = fixture({ applied: firstMigration+'\n'+secondMigration });
 const options = { ...f, root: f.root, selectorFile: f.file };
 const inputs = async () => ({ source: { commit:'1'.repeat(40),schema:'2'.repeat(64) }, manifest:'3'.repeat(64) });
 try {
  await developStack(options);
  const mounted = fs.readFileSync(f.file, 'utf8');
  await assert.rejects(developStack({ ...options, disable:true }), /database migrations differ/u);
  await assert.rejects(developStack({ ...options, disable:true, image:other, inputs:async () => ({...(await inputs()),manifest:'4'.repeat(64)}) }), /must match/u);
  assert.equal(f.upCount(),1);
  assert.equal(fs.readFileSync(f.file, 'utf8'),mounted);
  const ready = await developStack({ ...options, disable:true, image:other, inputs });
  assert.equal(ready.image, other);
  assert.deepEqual(ready.after.postgres,ready.before.postgres);
  assert.deepEqual(ready.after.backup,ready.before.backup);
  const again = await developStack(options);
  assert.equal(again.mode, 'development');
  assert.equal((await developStack({ ...options, disable:true })).image,other);
 } finally {f.close();}
});
test('selecting successive releases keeps a single prepared override and preserves earlier recovery files', async t => {
 const f = fixture();
 t.after(f.close);
 const options = { ...f, root: f.root, selectorFile: f.file };
 const inputs = async () => ({ source: { commit: '1'.repeat(40), schema: '2'.repeat(64) }, manifest: '3'.repeat(64) });
 const priorFiles = new Map();
 for (const digit of ['3', '4', '5', '6', '7', '8', '9', 'a']) {
  await developStack(options);
  const image = 'sha256:' + digit.repeat(64);
  const restored = await developStack({ ...options, disable: true, image, inputs });
  assert.equal(restored.image, image);
  const { files } = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(files.slice(0, -1), f.selector.files);
  priorFiles.set(files.at(-1), fs.readFileSync(files.at(-1), 'utf8'));
 }
 for (const [file, content] of priorFiles) assert.equal(fs.readFileSync(file, 'utf8'), content);
});
test('switch and disable touch only the app, preserving the original selector and state mounts',async()=>{
 const f=fixture();try {
  const first=await developStack({root:f.root,selectorFile:f.file,...f});assert.equal(first.mode,'development');assert.equal(first.appOnly,true);
  f.breakApp();
  const back=await developStack({root:f.root,selectorFile:f.file,disable:true,...f});assert.equal(back.mode,'prepared');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),f.selector);assert.equal(f.upCount(),2);
  const probe=f.calls.find(c=>c.args[2]==='run');assert.ok(probe.args.includes('none'));assert.ok(!probe.args.includes('/state'));
 }finally{f.close();}
});
test('a running checkout can bind verified patch metadata for the same dependency image', async t => {
 const f=fixture();t.after(f.close);
 const before=await developStack({root:f.root,selectorFile:f.file,...f});
 const record=before.after.noticeos.mounts.find(mount=>mount.target==='/dependency-image.json').source;
 const oldBytes=fs.readFileSync(record);
 fs.mkdirSync(path.join(f.root,'patches'));
 fs.writeFileSync(path.join(f.root,'patches','fixture.patch'),'approved fixture bytes');
 const refreshed=await developStack({root:f.root,selectorFile:f.file,...f});
 const updated=refreshed.after.noticeos.mounts.find(mount=>mount.target==='/dependency-image.json').source;
 assert.notEqual(updated,record);
 assert.deepEqual(JSON.parse(fs.readFileSync(updated)),dependencyDescription(f.root));
 assert.deepEqual(fs.readFileSync(record),oldBytes);
 assert.equal(refreshed.image,before.image);
 assert.deepEqual(refreshed.after.postgres,before.after.postgres);
});
test('returning to the prepared image keeps backup settings but refuses changed app settings', async () => {
 const f=fixture();try {
  const dev=await developStack({root:f.root,selectorFile:f.file,...f});
  const offsite='/synthetic/elsewhere';
  const backup=`NOTICEOS_BACKUP_OFFSITE_PARENT=${offsite}\n`;
  fs.writeFileSync(f.selector.envFile,backup+'NOTICEOS_TOWER_PORT=5910\n');
  await assert.rejects(developStack({root:f.root,selectorFile:f.file,disable:true,...f}),/prepared stack declarations changed/u);
  fs.writeFileSync(f.selector.envFile,backup+'NOTICEOS_NETWORK=changed-network\n');
  await assert.rejects(developStack({root:f.root,selectorFile:f.file,disable:true,...f}),/prepared stack declarations changed/u);
  assert.equal(f.upCount(),1);
  fs.writeFileSync(f.selector.envFile,backup);
  f.applyBackup(offsite);
  const back=await developStack({root:f.root,selectorFile:f.file,disable:true,...f});
  assert.equal(back.image,image);
  assert.notEqual(back.after.backup.id,dev.after.backup.id);
  assert.equal(back.after.backup.mounts.find(mount=>mount.target==='/backup-offsite').source,offsite);
  assert.deepEqual(back.after.backup,back.before.backup);
  assert.equal(fs.readFileSync(f.selector.envFile,'utf8'),backup);
  assert.equal(f.upCount(),2);
 }finally{f.close();}
});
test('returning to the prepared image detects a backup worker replaced during the app switch', async () => {
 const f=fixture({drift:'backup'});try {
  await developStack({root:f.root,selectorFile:f.file,...f});
  await assert.rejects(developStack({root:f.root,selectorFile:f.file,disable:true,...f}),/recovery did not complete/u);
  assert.equal(f.upCount(),2);
  assert.equal(fs.existsSync(path.join(f.root,'.local/stack-deploy/lock')),true);
 }finally{f.close();}
});
test('failed health restores the prior app; unexpected sibling or app drift retains recovery lock',async()=>{
 for(const settings of [{failure:true},{drift:true},{failure:true,appDrift:true}]) {
  const f=fixture(settings);try {
   await assert.rejects(developStack({root:f.root,selectorFile:f.file,...f}),settings.drift || settings.appDrift?/recovery did not complete/:/previous app is healthy/);
   assert.equal(f.upCount(),settings.drift || settings.appDrift?1:2);
   assert.equal(fs.existsSync(path.join(f.root,'.local/stack-deploy/lock')),Boolean(settings.drift || settings.appDrift));
  }finally{f.close();}
 }
});
const rebuilt='sha256:'+'c'.repeat(64);
const builder=(builds,result={image:rebuilt,platform:'linux/arm64'})=>async(options)=>{builds.push(options.platform);if(result instanceof Error) throw result;return result;};
test('os:dev stops for pending migrations before building or recreating the app',async t=>{
 const f=fixture();t.after(f.close);
 const builds=[];
 const options={...f,selectorFile:f.file,build:builder(builds)};
 await developStack(options);
 const records=[f.file,...['source.json','journal.json'].map(name=>path.join(f.root,'.local/stack-development',name))];
 const readRecords=()=>records.map(file=>fs.readFileSync(file,'utf8'));
 const before=readRecords();
 f.calls.length=0;
 f.stale.push(image);
 fs.writeFileSync(path.join(f.migrations,'0002_next.sql'),'SELECT 2;');
 await assert.rejects(developStack(options),/1 migration behind.*pnpm os:migrate/u);
 assert.deepEqual(builds,[]);
 assert.equal(f.calls.some(({args})=>args[2]==='run'),false);
 assert.equal(f.upCount(),1,'only the initial activation');
 assert.deepEqual(readRecords(),before);
 assert.equal(fs.existsSync(path.join(f.root,'.local/stack-deploy/lock')),false);
});
test('a named image whose packages do not match refuses before app activation, and nothing is built',async()=>{
 const f=fixture({stale:[other]});const builds=[];
 try {await assert.rejects(developStack({root:f.root,selectorFile:f.file,image:other,...f,build:builder(builds)}),/do not match this image/);assert.equal(f.upCount(),0);assert.deepEqual(builds,[]);}finally{f.close();}
});
test('when the checkout\'s packages changed, os:dev builds a matching image and runs the app on it',async()=>{
 const f=fixture({stale:[image]});const builds=[];
 try {
  const result=await developStack({root:f.root,selectorFile:f.file,...f,build:builder(builds)});
  assert.deepEqual(builds,['linux/arm64'],'built once, for the running image\'s platform');
  assert.equal(result.mode,'development');assert.equal(result.image,rebuilt);assert.equal(f.upCount(),1);
  assert.deepEqual(f.calls.filter(c=>c.args[2]==='run').map(c=>c.args.at(-3)),[image,rebuilt],'the new image is checked before the app moves');
 }finally{f.close();}
});
test('an app already on live source moves to a rebuilt image without returning to the prepared one first',async()=>{
 const f=fixture();const builds=[];
 try {
  await developStack({root:f.root,selectorFile:f.file,...f,build:builder(builds)});assert.deepEqual(builds,[]);
  f.breakApp();
  const pkg=JSON.parse(fs.readFileSync(path.join(f.root,'package.json')));pkg.dependencies.added='1.0.0';fs.writeFileSync(path.join(f.root,'package.json'),JSON.stringify(pkg));
  f.stale.push(image);
  const again=await developStack({root:f.root,selectorFile:f.file,...f,build:builder(builds)});
  assert.equal(again.image,rebuilt);assert.deepEqual(builds,['linux/arm64']);assert.equal(f.upCount(),2);
  const override=JSON.parse(fs.readFileSync(path.join(f.root,'.local/stack-development/source.json'),'utf8'));
  assert.ok(Object.values(override.volumes).every(volume=>volume.labels['cx.noticeos.dependency-image']===rebuilt),'the old image\'s dependency volumes are no longer declared');
  const back=await developStack({root:f.root,selectorFile:f.file,disable:true,...f});
  assert.equal(back.image,image,'os:prod still returns to the prepared image from before development');
 }finally{f.close();}
});
test('a failed build changes nothing',async()=>{
 const f=fixture({stale:[image]});const builds=[];
 try {await assert.rejects(developStack({root:f.root,selectorFile:f.file,...f,build:builder(builds,new Error('Development image build failed. Existing services were untouched.'))}),/build failed/);assert.equal(f.upCount(),0);}finally{f.close();}
});
test('unrelated configuration changes are refused',()=>{
 const f=fixture();try {
  const override=developmentOverride(f.root,image,options(f));const before={services:{noticeos:{image,environment:{},labels:{},volumes:[]},postgres:{image:other}}};
  const after=structuredClone(before);Object.assign(after.services.noticeos,override.services.noticeos);after.volumes=override.volumes;
  assertDevelopmentComposition(before,after,override);after.services.postgres.image=image;
  assert.throws(()=>assertDevelopmentComposition(before,after,override),/more than/);
  const withStore=structuredClone(before);withStore.volumes={store:{name:'store'}};
  assert.throws(()=>assertDevelopmentComposition(withStore,{...before,services:{...before.services,noticeos:after.services.noticeos},volumes:override.volumes},override),/existing volume/);
  const snapshot={noticeos:{id:'a',image,mounts:[]},dolt:{id:'d',image:other,mounts:[]}};
  assert.throws(()=>assertPreserved(snapshot,{...snapshot,dolt:{...snapshot.dolt,id:'new'}},{image}),/store or backup/);
 }finally{f.close();}
});
test('help does not touch a stack',async()=>{let output='';assert.equal(await main(['--help'],{out:{write:s=>output+=s}}),0);assert.match(output,/Usage/);});
test('a failed rebuild after a transient probe error restores the healthy development image and override',async()=>{
 const f=fixture({failUps:[2]});const builds=[];
 try {
  await developStack({root:f.root,selectorFile:f.file,...f,build:builder(builds)});
  const overrideFile=path.join(f.root,'.local/stack-development/source.json');const original=fs.readFileSync(overrideFile,'utf8');
  f.interruptNextProbe();
  await assert.rejects(developStack({root:f.root,selectorFile:f.file,...f,build:builder(builds)}),/previous app is healthy again/);
  assert.deepEqual(builds,['linux/arm64']);
  assert.equal(f.upCount(),3);assert.equal(fs.readFileSync(overrideFile,'utf8'),original,'the old dependency image is declared again');
  assert.equal(fs.existsSync(path.join(f.root,'.local/stack-deploy/lock')),false);
 }finally{f.close();}
});
for(const previous of ['unhealthy','healthy but incompatible']) {
 test(`a failed development switch keeps the new image and releases the lock when the old app was ${previous}`,async t=>{
  const f=fixture({failUps:[2]});t.after(f.close);
  const builds=[];
  const options={...f,selectorFile:f.file,build:builder(builds)};
  await developStack(options);
  if(previous==='unhealthy') {
   f.breakApp();
   f.interruptNextProbe();
  } else f.stale.push(image);
  await assert.rejects(developStack(options),/running, unhealthy.*pnpm os:logs -- noticeos/u);
  assert.deepEqual(builds,['linux/arm64']);
  assert.equal(f.upCount(),2,'no attempt to restart the unusable image');
  const dir=path.join(f.root,'.local/stack-development');
  const override=JSON.parse(fs.readFileSync(path.join(dir,'source.json'),'utf8'));
  assert.equal(override.services.noticeos.image,rebuilt);
  const journal=JSON.parse(fs.readFileSync(path.join(dir,'journal.json'),'utf8'));
  assert.equal(journal.phase,'failed-development');
  assert.equal(journal.after.noticeos.image,rebuilt);
  assert.equal(fs.existsSync(path.join(f.root,'.local/stack-deploy/lock')),false);
  const back=await developStack({...options,disable:true});
  assert.equal(back.image,image);
 });
}
