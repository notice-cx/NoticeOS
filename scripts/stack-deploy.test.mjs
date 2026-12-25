import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildApplicationImage, buildDevelopmentImage, prepareDeployment, applyDeployment, readDeploymentPlan, main, SOURCE_REPOSITORY } from './stack-deploy.mjs';
import { runCommand } from './run-command.mjs';
import { STACK_SOURCES } from './installation-layout.mjs';
// The Docker CLI's and Compose's notices travel in the image beside the other tools'.
const NOTICES = ['docker-cli-28.5.2-LICENSE.txt', 'docker-cli-28.5.2-NOTICE.txt', 'docker-compose-2.40.3-LICENSE.txt', 'docker-compose-2.40.3-NOTICE.txt'].map(file => `deploy/compose/licenses/${file}`);

const OLD = 'sha256:' + 'b'.repeat(64);
const NEW = 'sha256:' + 'a'.repeat(64);
const required = ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','tsconfig.base.json','LICENSE','THIRD_PARTY_NOTICES.md',
  'deploy/compose/licenses/sources.json',
  'apps/tower/wrangler.jsonc','workers/ingest/wrangler.jsonc','db/postgres/tables.json','db/postgres/roles.sql',
  'db/postgres/migrations/0001_baseline.sql','deploy/compose/Dockerfile','deploy/compose/entrypoint.mjs','deploy/compose/development.mjs','deploy/compose/health.mjs',
  ...NOTICES, ...STACK_SOURCES.filter(file => file !== 'db/postgres/roles.sql'), 'deploy/compose/noticeos'];
function fixture(t) {
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'noticeos-deploy-test-'));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,'source'); fs.mkdirSync(root);
  const env={PATH:process.env.PATH,HOME:parent,TMPDIR:parent,DO_NOT_FORWARD:'PRIVATE-SENTINEL'};
  const write=(file,body='public')=>{ const target=path.join(root,file); fs.mkdirSync(path.dirname(target),{recursive:true}); fs.writeFileSync(target,body); };
  required.forEach(file=>write(file)); write('apps/tower/src/App.tsx');
  write('installation/private.json','PRIVATE-SENTINEL'); write('.beads/config.yaml','PRIVATE-SENTINEL');
  const git=(...args)=>execFileSync('git',args,{cwd:root,env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('-c','init.defaultBranch=main','init'); git('config','user.name','Synthetic'); git('config','user.email','synthetic@example.com');
  const commit=()=>{git('add','.');git('-c','core.hooksPath=/dev/null','commit','-m','synthetic');return git('rev-parse','HEAD');};
  const baselineCommit=commit();
  const composeFile=path.join(parent,'compose.json'); const envFile=path.join(parent,'compose.env'); const selectorFile=path.join(parent,'stack.json');
  const selector={project:'synthetic',files:[composeFile],envFile,dockerHost:'unix:///fixture/docker.sock'};
  const model={name:'synthetic',services:{noticeos:{image:OLD,read_only:true,volumes:[{type:'bind',source:'/fixture/state',target:'/state'}],environment:{INTERNAL:'PRIVATE-SENTINEL'}},postgres:{image:'postgres:fixture'},dolt:{image:'dolt:fixture'},backup:{image:'backup:fixture'}}};
  fs.writeFileSync(composeFile,JSON.stringify(model)); fs.writeFileSync(envFile,'PRIVATE-SENTINEL'); fs.writeFileSync(selectorFile,JSON.stringify(selector));
  const containers=Object.fromEntries(['noticeos','postgres','dolt','backup'].map((name,i)=>[name,{
    Id:String(i+1).repeat(64),Image:i===0?OLD:'sha256:'+String(i+2).repeat(64),
    Config:{Labels:{'com.docker.compose.project':'synthetic','com.docker.compose.service':name}},
    // The stopped task server an installation set up while its tasks were in Dolt keeps.
    State:name==='dolt'?{Status:'exited',Health:{Status:''}}:{Status:'running',Health:{Status:'healthy'}},Mounts:[{Type:'bind',Source:'/fixture/'+name,Destination:'/state',RW:true}],
  }]));
  const images=new Map([[OLD,{Id:OLD,Os:'linux',Architecture:'arm64',Config:{Labels:{}}}]]);
  const calls=[]; const contexts=[]; let output=''; let updates=0;
  // What the new app's report-delivery job answers: Ntasks took each commit.
  const told=sent=>({code:0,stdout:JSON.stringify({told:true,commits:sent.commits.length,moved:sent.commits.length})+'\n'});
  const control={reports:[],report:told,database:{ok:true},databaseCalls:0,failUpdate:false,failRecovery:false,drift:false,extraConfig:false,builtImage:NEW,timedOut:false,foreignApp:false,buildThrows:false,buildTimeout:false,asked:0,answers:true,failedState:{Status:'running',Health:{Status:'unhealthy'}}};
  const run=async(command,args,options)=>{
    if(command==='git') {assert.equal(options.cwd,root);if(control.gitFails?.(args)) return {code:128,stdout:'',stderr:'fatal: synthetic'};return runCommand(command,args,{...options,env});}
    assert.equal(command,'docker'); assert.equal(args[0],'--host'); assert.equal(args[1],selector.dockerHost);
    assert.equal(options.env.DO_NOT_FORWARD,undefined); assert.ok(options.timeoutMs<=600000);
    const step=args.slice(2); calls.push(step);
    if(step[0]==='build') {
      const context=step.at(-1); contexts.push(path.dirname(context));
      assert.equal(options.inherit,true,'a build shows Docker\'s own output');
      if(control.buildThrows) throw new Error('PRIVATE-SENTINEL');
      if(control.buildTimeout) return {code:124,timedOut:true,stdout:''};
      if(control.buildFails) return {code:1,stdout:''};
      assert.equal(fs.existsSync(path.join(context,'installation')),false); assert.equal(fs.existsSync(path.join(context,'.beads')),false);
      const version=JSON.parse(fs.readFileSync(path.join(context,'container-source.json'),'utf8')).version;
      assert.equal(version.commit,git('rev-parse','HEAD'));assert.equal(version.modified,false);
      assert.ok(Number.isFinite(Date.parse(version.committedAt)));
      const labels=Object.fromEntries(step.flatMap((word,i)=>word==='--label'?[step[i+1].split('=')]:[]));
      images.set(control.builtImage,{Id:control.builtImage,Os:'linux',Architecture:'arm64',Config:{Labels:labels}});
      fs.writeFileSync(step[step.indexOf('--iidfile')+1],control.builtImage);
      return {code:0,stdout:''};
    }
    if(step[0]==='image') {const row=images.get(step[2]);return {code:row?0:1,stdout:JSON.stringify(row?[row]:[])};}
    if(step[0]==='exec'&&step.at(-1)==='report-delivery') {
      assert.deepEqual(step,['exec','--interactive',containers.noticeos.Id,'node','deploy/compose/entrypoint.mjs','report-delivery']);
      const sent=JSON.parse(options.stdin);control.reports.push(sent);return control.report(sent);
    }
    if(step[0]==='exec') {assert.deepEqual(step.slice(2),['node','deploy/compose/health.mjs']);control.asked++;return {code:control.answers?0:1,stdout:''};}
    if(step[0]==='logs') return {code:0,stdout:'REFUSING to start: synthetic cause\n',stderr:''};
    if(step[0]==='inspect') return {code:0,stdout:JSON.stringify(Object.values(containers).filter(row=>row.Id===step[1]))};
    assert.equal(step[0],'compose');assert.equal(step[2],selector.project);
    const files=step.flatMap((word,i)=>word==='-f'?[step[i+1]]:[]); const end=step.indexOf('--env-file');assert.equal(step[end+1],envFile);
    const action=step.slice(end+2);
    const config=()=>{const current=structuredClone(model);for(const file of files.slice(1)) Object.assign(current.services.noticeos,JSON.parse(fs.readFileSync(file,'utf8')).services.noticeos);
      if(control.extraConfig && files.length>1) current.services.postgres.image='changed'; return current;};
    if(action[0]==='config') return {code:0,stdout:JSON.stringify(config())};
    if(action[0]==='ps') return {code:0,stdout:JSON.stringify(Object.entries(containers).map(([Service,row])=>({Project:'synthetic',Service,ID:row.Id,State:row.State.Status,Health:row.State.Health?.Status??''})))};
    assert.deepEqual(action,['up','--detach','--no-deps','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','90','noticeos']);
    assert.equal(options.timeoutMs,130000);updates++;
    const image=config().services.noticeos.image; const failed=updates===1?control.failUpdate:control.failRecovery;
    containers.noticeos={...containers.noticeos,Id:(updates===1?'e':'f').repeat(64),Image:image,Config:{Labels:{...containers.noticeos.Config.Labels,...images.get(image).Config.Labels}},RestartCount:failed?control.failedRestarts??0:0,State:failed?control.failedState:{Status:'running',...(control.unreported?{}:{Health:{Status:'healthy'}})}};
    if(control.drift) containers.postgres.Id='c'.repeat(64);
    if(control.foreignApp) containers.noticeos.Image='sha256:'+'d'.repeat(64);
    return {code:failed?1:0,timedOut:control.timedOut,stdout:'',stderr:'PRIVATE-SENTINEL'};
  };
  const out={write:value=>{output+=value;}};
  const database=async(declared,{root:checked})=>{control.databaseCalls++;assert.deepEqual(declared,selector);assert.equal(checked,root);return control.database;};
  const options={root,selectorFile,baselineCommit,run,env,out,database,healthWaitMs:0};
  return {parent,root,write,git,commit,baselineCommit,selectorFile,selector,composeFile,model,containers,images,calls,contexts,control,options,output:()=>output,
    prepare:()=>prepareDeployment(options),build:()=>buildApplicationImage({...options,dockerHost:selector.dockerHost,platform:'linux/arm64'}),
    writes:()=>calls.filter(call=>call[0]==='compose'&&call.includes('up'))};
}

test('artifact preparation binds public committed bytes to main and removes its own context',async t=>{
  const f=fixture(t); const built=await f.build();
  assert.equal(built.commit,f.baselineCommit);assert.equal(built.image,NEW);assert.match(built.source,/^[a-f0-9]{64}$/);
  assert.deepEqual(f.calls.map(call=>call[0]),['build','image']);assert.equal(f.writes().length,0);
  assert.ok(f.contexts.every(dir=>!fs.existsSync(dir)));assert.ok(!f.output().includes('PRIVATE-SENTINEL'));
});
test('dirty source and committed symlinks refuse before Docker access',async t=>{
  const f=fixture(t);f.write('apps/tower/src/App.tsx','changed');await assert.rejects(f.build(),/clean checkout/);assert.equal(f.calls.length,0);
  f.git('restore','apps/tower/src/App.tsx');fs.unlinkSync(path.join(f.root,'apps/tower/src/App.tsx'));fs.symlinkSync('/fixture/private',path.join(f.root,'apps/tower/src/App.tsx'));f.commit();
  await assert.rejects(f.build(),/symlinks/);assert.equal(f.calls.length,0);
});
test('first deployment requires the recorded old source and refuses role changes',async t=>{
  const f=fixture(t);await assert.rejects(prepareDeployment({...f.options,baselineCommit:null}),/no schema revision/);
  f.write('db/postgres/roles.sql','changed permissions');f.commit();await assert.rejects(f.prepare(),/changes the Postgres roles; that is operator maintenance/);assert.equal(f.writes().length,0);assert.ok(!f.calls.some(call=>call[0]==='build'));
  assert.equal(f.control.databaseCalls,0);
});
test('main with a new migration updates only once the database has it',async t=>{
  const f=fixture(t);f.write('db/postgres/migrations/0002_next.sql','select 1;');f.commit();
  f.control.database={ok:false,line:'the database is 1 migration behind this code; pnpm os:migrate -- --apply brings it up to date'};
  await assert.rejects(f.prepare(),/does not have yet: the database is 1 migration behind this code; pnpm os:migrate -- --apply brings it up to date\. Then run the update again/);
  assert.ok(!f.calls.some(call=>call[0]==='build'));assert.equal(f.writes().length,0);
  f.control.database={ok:true};const plan=await f.prepare();
  assert.equal(plan.commit,f.git('rev-parse','HEAD'));assert.equal(f.writes().length,0);
});
test('an unchanged schema never asks the database',async t=>{
  const f=fixture(t);await f.prepare();assert.equal(f.control.databaseCalls,0);
});
test('at a terminal the update shows its plan and applies only what was confirmed',async t=>{
  const f=fixture(t);const questions=[];
  const ask=answer=>async q=>{questions.push(q);return answer;};
  assert.equal(await main(['--config',f.selectorFile,'--baseline-commit',f.baselineCommit],{...f.options,interactive:true,question:ask('')}),0);
  assert.match(questions[0],/Type update to apply it/);assert.equal(f.writes().length,0);assert.match(f.output(),/Nothing was changed\. To apply this plan later: pnpm os:update -- --apply/);
  assert.equal(await main(['--config',f.selectorFile,'--baseline-commit',f.baselineCommit],{...f.options,interactive:true,question:ask('update')}),0);
  assert.equal(f.writes().length,1);assert.match(f.output(),/Deployed /);
});
test('without a terminal the update prepares and prints the command that applies it',async t=>{
  const f=fixture(t);
  assert.equal(await main(['--config',f.selectorFile,'--baseline-commit',f.baselineCommit],{...f.options,interactive:false}),0);
  assert.equal(f.writes().length,0);assert.match(f.output(),/To apply it: pnpm os:update -- --apply '\/.+\.json'/);
});
test('a prepared image can be reused without building or changing existing services',async t=>{
  const f=fixture(t);const built=await f.build();f.calls.length=0;
  const plan=await prepareDeployment({...f.options,preparedImage:built.image});
  assert.equal(plan.image,built.image);assert.equal(readDeploymentPlan(plan.file).commit,built.commit);
  assert.ok(!f.calls.some(call=>call[0]==='build'));assert.equal(f.writes().length,0);
});
test('application update preserves siblings/mounts, pins the selector and records rollback',async t=>{
  const f=fixture(t);const plan=await f.prepare();const siblings=structuredClone(f.containers);const prior=fs.readFileSync(f.composeFile,'utf8');
  await applyDeployment(plan.file,f.options);
  assert.equal(f.writes().length,1);for(const name of ['postgres','dolt','backup']) assert.deepEqual(f.containers[name],siblings[name]);
  assert.deepEqual(f.containers.noticeos.Mounts,siblings.noticeos.Mounts);assert.equal(f.containers.noticeos.Image,NEW);assert.equal(fs.readFileSync(f.composeFile,'utf8'),prior);
  const selector=JSON.parse(fs.readFileSync(f.selectorFile,'utf8'));assert.equal(selector.files.length,2);assert.ok(selector.files[1].endsWith('/current.json'));
  const previous=JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/previous.json'),'utf8'));assert.equal(previous.image,OLD);assert.equal(previous.commit,f.baselineCommit);
  assert.equal(fs.existsSync(path.join(f.parent,'stack-deploy/lock')),false);assert.ok(!f.output().includes('PRIVATE-SENTINEL'));
  const rollback=await prepareDeployment({...f.options,rollback:true});assert.equal(rollback.source,null);assert.equal(rollback.legacySource,true);
  await applyDeployment(rollback.file,f.options);assert.equal(f.containers.noticeos.Image,OLD);
});
test('a second deployment compares the existing active override before replacing it',async t=>{
  const f=fixture(t);await applyDeployment((await f.prepare()).file,f.options);
  f.write('apps/tower/src/App.tsx','next release');f.commit();f.control.builtImage='sha256:'+'c'.repeat(64);
  const next=await f.prepare();await applyDeployment(next.file,f.options);assert.equal(f.containers.noticeos.Image,f.control.builtImage);
  assert.equal(JSON.parse(fs.readFileSync(f.selectorFile,'utf8')).files.length,2);
});
test('a successful update tells Ntasks that each merge the new image holds and the old one did not went live',async t=>{
  const f=fixture(t);await applyDeployment((await f.prepare()).file,f.options);
  assert.deepEqual(f.control.reports,[],'an update to the running source installs no merge');
  const next=()=>{f.write('apps/tower/src/App.tsx',`release ${f.control.reports.length}-${Math.random()}`);return f.commit();};
  const installed=[next(),next()].reverse();f.control.builtImage='sha256:'+'c'.repeat(64);
  await applyDeployment((await f.prepare()).file,f.options);
  assert.deepEqual(f.control.reports,[{repository:SOURCE_REPOSITORY,stage:'live',commits:installed}]);
  assert.match(f.output(),/Told Ntasks that 2 merges went live; it marked 2 tasks Live\./);
  const record=JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/delivery.json'),'utf8'));assert.equal(record.commit,installed[0]);
  const rollback=await prepareDeployment({...f.options,rollback:true});await applyDeployment(rollback.file,f.options);
  assert.equal(f.control.reports.length,1,'a rollback installs no merge');
});
test('a failed update reports nothing',async t=>{
  const f=fixture(t);f.write('apps/tower/src/App.tsx','next');f.commit();f.control.failUpdate=true;
  await assert.rejects(applyDeployment((await f.prepare()).file,f.options),/previous image is healthy again/);
  assert.deepEqual(f.control.reports,[]);assert.doesNotMatch(f.output(),/Ntasks/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/delivery.json'),'utf8')).commit,f.baselineCommit,'the checkpoint stays at the running image');
});
test('an update Ntasks was not told about still completes, says so, keeps the checkpoint, and the next update tells it those merges too',async t=>{
  const notTold=/Ntasks was not told about this update: (.+)\. Its tasks stay at Merged until a later update reports them\./;
  const mayNot=/Ntasks may not have been told about this update: (.+)\. Any task it did not mark Live stays at Merged until a later update reports it\./;
  const answer=value=>()=>({code:1,stdout:JSON.stringify({told:false,...value})});
  const answers=[
    ['not connected',answer({reason:'not-connected'}),notTold,/no task service is connected/],
    ['refused',answer({reason:'refused',detail:'refused: Ntasks refused this installation\'s service credential.'}),notTold,/: Ntasks refused this installation's service credential\. Its tasks/],
    ['rate limited',answer({reason:'rate-limited'}),notTold,/Ntasks did not answer \(rate-limited\)/],
    ['timed out',()=>({code:124,timedOut:true,stdout:''}),mayNot,/the report did not finish in time/],
    ['ingest timed out',answer({reason:'timeout'}),mayNot,/Ntasks did not answer \(timeout\)/],
    ['partly told',answer({reason:'network',commitsTold:1,moved:1}),/Ntasks confirmed 1 of the merges this update installed before it stopped: Ntasks did not answer \(network\)\. It marked 1 task Live; whether it took the rest is unknown\. Any task it did not mark Live stays at Merged/,/./],
    ['partly told, then rate limited',answer({reason:'rate-limited',commitsTold:1,moved:0}),/Ntasks confirmed 1 of the merges .+ It marked 0 tasks Live/,/./],
    ['refused job',()=>({code:2,stdout:'',stderr:'NoticeOS container refused'}),mayNot,/the report job gave no answer/],
    ['thrown',()=>{throw new Error('PRIVATE-SENTINEL');},mayNot,/the report job gave no answer/],
  ];
  for(const [name,report,said,why] of answers) {
    const f=fixture(t);f.write('apps/tower/src/App.tsx','missed');const missed=f.commit();f.control.report=report;
    const saved=[];const persist=(file,bytes)=>{if(file.endsWith('/delivery.json')) saved.push(JSON.parse(bytes).commit);fs.writeFileSync(file,bytes);};
    const deployed=await applyDeployment((await f.prepare()).file,{...f.options,persist});
    assert.equal(f.containers.noticeos.Image,NEW,name);assert.equal(deployed.image,NEW,name);
    assert.match(f.output(),said,name);assert.match(f.output(),why,name);
    assert.deepEqual(saved,[f.baselineCommit],`${name}: only the checkpoint saved before the update`);
    assert.ok(!f.output().includes('PRIVATE-SENTINEL'),name);assert.equal(fs.existsSync(path.join(f.parent,'stack-deploy/lock')),false,name);
    f.write('apps/tower/src/App.tsx','next');const next=f.commit();f.control.builtImage='sha256:'+'c'.repeat(64);f.control.report=sent=>({code:0,stdout:JSON.stringify({told:true,commits:sent.commits.length,moved:1})});
    await applyDeployment((await f.prepare()).file,f.options);
    assert.deepEqual(f.control.reports.at(-1).commits,[next,missed],name);assert.match(f.output(),/Told Ntasks that 2 merges went live; it marked 1 task Live\./,name);
  }
});
test('a checkout with part of main\'s history reports nothing and keeps the checkpoint',async t=>{
  const record=f=>JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/delivery.json'),'utf8')).commit;
  const f=fixture(t);await applyDeployment((await f.prepare()).file,f.options);
  f.write('apps/tower/src/App.tsx','missed');const missed=f.commit();f.control.builtImage='sha256:'+'c'.repeat(64);
  const run=f.options.run;const shallow=(command,args,options)=>command==='git'&&args[0]==='rev-parse'&&args[1]==='--is-shallow-repository'?{code:0,stdout:'true\n',stderr:''}:run(command,args,options);
  await applyDeployment((await f.prepare()).file,{...f.options,run:shallow});
  assert.match(f.output(),/Ntasks was not told about this update: this checkout holds only part of main's history; `git fetch --unshallow` lets the next update report these merges\./);
  assert.deepEqual(f.control.reports,[]);assert.equal(record(f),f.baselineCommit);
  f.write('apps/tower/src/App.tsx','next');const next=f.commit();f.control.builtImage='sha256:'+'d'.repeat(64);
  await applyDeployment((await f.prepare()).file,f.options);
  assert.deepEqual(f.control.reports.at(-1).commits,[next,missed]);assert.equal(record(f),next);
});
test('the delivery checkpoint is saved before the app changes, and kept when Git cannot read the merges',async t=>{
  const record=f=>JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/delivery.json'),'utf8')).commit;
  for(const start of ['first report','saved checkpoint']) {
    const f=fixture(t);
    if(start==='saved checkpoint') {await applyDeployment((await f.prepare()).file,f.options);assert.equal(record(f),f.baselineCommit);}
    f.write('apps/tower/src/App.tsx','missed');const missed=f.commit();
    f.control.report=()=>{
      assert.equal(record(f),f.baselineCommit,'saved before the report runs');
      assert.ok(fs.existsSync(path.join(f.parent,'stack-deploy/lock')),'the report runs under the stack lock');
      return {code:0,stdout:JSON.stringify({told:true,commits:1,moved:1})};
    };
    f.control.gitFails=args=>args[0]==='rev-list';
    if(start==='saved checkpoint') f.control.builtImage='sha256:'+'c'.repeat(64);
    await applyDeployment((await f.prepare()).file,f.options);
    assert.match(f.output(),new RegExp(`Ntasks was not told about this update: this checkout cannot list the merges since ${f.baselineCommit.slice(0,12)}\\.`),start);
    assert.equal(record(f),f.baselineCommit,start);assert.equal(f.control.reports.length,0,start);
    f.control.gitFails=null;f.write('apps/tower/src/App.tsx','next');const next=f.commit();f.control.builtImage='sha256:'+'d'.repeat(64);
    await applyDeployment((await f.prepare()).file,f.options);
    assert.deepEqual(f.control.reports.at(-1).commits,[next,missed],start);assert.equal(record(f),next,start);
  }
});
test('a checkpoint main\'s history no longer contains still bounds the merges reported',async t=>{
  const file=f=>path.join(f.parent,'stack-deploy/delivery.json');
  const f=fixture(t);await applyDeployment((await f.prepare()).file,f.options);
  f.git('checkout','-q','-b','rewritten');f.write('apps/tower/src/App.tsx','rewritten');const rewritten=f.commit();f.git('checkout','-q','main');
  fs.writeFileSync(file(f),JSON.stringify({...JSON.parse(fs.readFileSync(file(f),'utf8')),commit:rewritten}));
  f.write('apps/tower/src/App.tsx','missed');const missed=f.commit();f.control.builtImage='sha256:'+'c'.repeat(64);
  f.control.report=()=>({code:1,stdout:JSON.stringify({told:false,reason:'network'})});
  await applyDeployment((await f.prepare()).file,f.options);
  assert.deepEqual(f.control.reports.at(-1).commits,[missed]);assert.equal(JSON.parse(fs.readFileSync(file(f),'utf8')).commit,rewritten);
  f.write('apps/tower/src/App.tsx','next');const next=f.commit();f.control.builtImage='sha256:'+'d'.repeat(64);
  f.control.report=sent=>({code:0,stdout:JSON.stringify({told:true,commits:sent.commits.length,moved:sent.commits.length})});
  await applyDeployment((await f.prepare()).file,f.options);
  assert.deepEqual(f.control.reports.at(-1).commits,[next,missed],'the merges of the update whose report failed are sent again');
  assert.equal(JSON.parse(fs.readFileSync(file(f),'utf8')).commit,next);
});
test('a delivery checkpoint that is there but cannot be read is never replaced',async t=>{
  const file=f=>path.join(f.parent,'stack-deploy/delivery.json');
  const before=fixture(t);before.write('apps/tower/src/App.tsx','next');before.commit();const plan=await before.prepare();
  fs.mkdirSync(file(before));
  await assert.rejects(applyDeployment(plan.file,before.options),/^Error: The delivery checkpoint \(stack-deploy\/delivery\.json\) cannot be read; nothing was changed\.$/);
  assert.equal(before.writes().length,0);assert.equal(before.containers.noticeos.Image,OLD);assert.ok(fs.statSync(file(before)).isDirectory());
  assert.equal(fs.existsSync(path.join(before.parent,'stack-deploy/lock')),false);
  const after=fixture(t);after.write('apps/tower/src/App.tsx','next');after.commit();
  const run=after.options.run;
  const unreadable=(command,args,options)=>{
    if(command==='git'&&args[1]==='--is-shallow-repository') {fs.rmSync(file(after));fs.mkdirSync(file(after));}
    return run(command,args,options);
  };
  await applyDeployment((await after.prepare()).file,{...after.options,run:unreadable});
  assert.equal(after.containers.noticeos.Image,NEW);assert.deepEqual(after.control.reports,[]);assert.ok(fs.statSync(file(after)).isDirectory());
  assert.match(after.output(),/Ntasks was not told about this update: its delivery checkpoint \(stack-deploy\/delivery\.json\) cannot be read\./);
});
test('an update that cannot save the delivery checkpoint stops before it changes the app',async t=>{
  const f=fixture(t);f.write('apps/tower/src/App.tsx','next');f.commit();const plan=await f.prepare();
  const persist=(file,bytes)=>{if(file.endsWith('/delivery.json')) throw new Error('synthetic full disk');fs.writeFileSync(file,bytes);};
  await assert.rejects(applyDeployment(plan.file,{...f.options,persist}),/^Error: The delivery checkpoint could not be saved beside the stack; nothing was changed\.$/);
  assert.equal(f.writes().length,0);assert.equal(f.containers.noticeos.Image,OLD);assert.deepEqual(f.control.reports,[]);
  assert.equal(fs.existsSync(path.join(f.parent,'stack-deploy/lock')),false);
});
test('the CLI update exits 0 when Ntasks was not told',async t=>{
  const f=fixture(t);f.write('apps/tower/src/App.tsx','next');f.commit();f.control.report=()=>({code:1,stdout:JSON.stringify({told:false,reason:'network'})});
  assert.equal(await main(['--config',f.selectorFile,'--baseline-commit',f.baselineCommit],{...f.options,interactive:true,question:async()=>'update'}),0);
  assert.equal(f.containers.noticeos.Image,NEW);assert.match(f.output(),/Ntasks may not have been told about this update: Ntasks did not answer \(network\)/);
});
test('tampered plan, replaced containers and changed declarations refuse before update without overwriting operator input',async t=>{
  for(const defect of ['plan','container','input','main','image']) {
    const f=fixture(t);const plan=await f.prepare();
    if(defect==='plan') fs.appendFileSync(plan.file,' ');
    if(defect==='container') f.containers.postgres.Id='c'.repeat(64);
    if(defect==='input') fs.appendFileSync(f.composeFile,' ');
    if(defect==='main') {f.write('apps/tower/src/App.tsx','changed');f.commit();}
    if(defect==='image') f.images.get(NEW).Config.Labels['org.opencontainers.image.revision']='d'.repeat(40);
    const input=fs.readFileSync(f.composeFile,'utf8');const selector=fs.readFileSync(f.selectorFile,'utf8');
    await assert.rejects(applyDeployment(plan.file,f.options));assert.equal(f.writes().length,0);
    assert.equal(fs.readFileSync(f.composeFile,'utf8'),input);assert.equal(fs.readFileSync(f.selectorFile,'utf8'),selector);
    assert.equal(fs.existsSync(path.join(f.parent,'stack-deploy/lock')),false);
  }
});
test('effective changes beyond app image refuse before update and a concurrent deploy keeps its lock',async t=>{
  const f=fixture(t);const plan=await f.prepare();f.control.extraConfig=true;await assert.rejects(applyDeployment(plan.file,f.options),/more than/);assert.equal(f.writes().length,0);
  const lock=path.join(f.parent,'stack-deploy/lock');fs.writeFileSync(lock,'other owner');await assert.rejects(applyDeployment(plan.file,f.options),/stack lock/);assert.equal(fs.readFileSync(lock,'utf8'),'other owner');
});
test('failed health restores only the previous app image and leaves the original selector intact',async t=>{
  const f=fixture(t);const plan=await f.prepare();const selector=fs.readFileSync(f.selectorFile,'utf8');const siblings=structuredClone(f.containers);f.control.failUpdate=true;
  await assert.rejects(applyDeployment(plan.file,f.options),/failed: the new app did not become healthy \(Docker reported it running, unhealthy\)\..*previous image is healthy again/);assert.equal(f.writes().length,2);assert.equal(f.containers.noticeos.Image,OLD);
  for(const name of ['postgres','dolt','backup']) assert.deepEqual(f.containers[name],siblings[name]);assert.equal(fs.readFileSync(f.selectorFile,'utf8'),selector);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/journal.json'),'utf8')).phase,'rolled-back');
});
test('a rollback says what stopped the new app and keeps its last log lines',async t=>{
  const f=fixture(t);const plan=await f.prepare();f.control.failUpdate=true;f.control.failedState={Status:'restarting',ExitCode:1};f.control.failedRestarts=3;
  await assert.rejects(applyDeployment(plan.file,f.options),/Docker reported it restarting, exit code 1, restarts: 3\)\. Its last log lines are in .*failed-app\.log\. The previous image is healthy again/);
  assert.match(fs.readFileSync(path.join(f.parent,'stack-deploy/failed-app.log'),'utf8'),/synthetic cause/);
  assert.match(JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/journal.json'),'utf8')).reason,/restarting, exit code 1/);
});
test('an app whose image has no health check is asked itself, before and after an update',async t=>{
  const f=fixture(t);delete f.containers.noticeos.State.Health;f.control.answers=false;
  await assert.rejects(f.prepare(),/^Error: noticeos is running; an update needs every service running and healthy/);
  f.control.answers=true;f.control.unreported=true;
  const plan=await f.prepare();await applyDeployment(plan.file,f.options);assert.equal(f.containers.noticeos.Image,NEW);
  f.control.answers=false;f.containers.noticeos.State.Health={Status:'healthy'};f.control.asked=0;
  await prepareDeployment({...f.options,rollback:true});assert.equal(f.control.asked,0,'the health Docker reports is the answer');
});
test('unrelated drift or failed recovery retains a recovery journal and never mutates databases',async t=>{
  for(const drift of [true,false]) {
    const f=fixture(t);const plan=await f.prepare();f.control.failUpdate=true;f.control.failRecovery=true;f.control.drift=drift;
    await assert.rejects(applyDeployment(plan.file,f.options),/operator recovery/);assert.equal(f.writes().length,drift?1:2);
    const journal=JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/journal.json'),'utf8'));assert.equal(journal.phase,'recovery-required');assert.equal(journal.previousImage,OLD);assert.ok(fs.existsSync(plan.file));
    assert.ok(fs.existsSync(path.join(f.parent,'stack-deploy/lock')));
  }
});
test('CLI rejects conflicting or duplicate modes without reading a selector or connecting',async()=>{
  let output='';const out={write:value=>{output+=value;}};const run=()=>{throw new Error('PRIVATE-SENTINEL');};
  assert.equal(await main(['--help'],{out,err:out,run}),0);
  for(const args of [['--apply','/unused','--prepare'],['--prepare','--prepare'],['--build-only','--config','/unused'],['--rollback','--image',NEW],['--docker-host','unix:///unused']]) assert.equal(await main(args,{out,err:out,run}),1);
  assert.ok(!output.includes('PRIVATE-SENTINEL'));
});

test('uncertain timeout or a foreign replacement refuses automatic recovery',async t=>{
  for(const timedOut of [true,false]) {
    const f=fixture(t);const plan=await f.prepare();f.control.failUpdate=true;
    f.control.timedOut=timedOut;f.control.foreignApp=!timedOut;
    await assert.rejects(applyDeployment(plan.file,f.options),/operator recovery/);assert.equal(f.writes().length,1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.parent,'stack-deploy/journal.json'),'utf8')).phase,'recovery-required');
    assert.ok(fs.existsSync(path.join(f.parent,'stack-deploy/lock')));
  }
});
test('journal failures still recover the app and restore the prior rollback record',async t=>{
  const f=fixture(t);await applyDeployment((await f.prepare()).file,f.options);
  const previousFile=path.join(f.parent,'stack-deploy/previous.json');const previous=fs.readFileSync(previousFile,'utf8');const selector=fs.readFileSync(f.selectorFile,'utf8');
  f.write('apps/tower/src/App.tsx','next');f.commit();f.control.builtImage='sha256:'+'c'.repeat(64);const plan=await f.prepare();
  let healthyFailed=false;
  const persist=(file,bytes)=>{
    if(file.endsWith('/journal.json') && (healthyFailed || JSON.parse(bytes).phase==='healthy')) {healthyFailed=true;throw new Error('synthetic full disk');}
    fs.writeFileSync(file,bytes);
  };
  await assert.rejects(applyDeployment(plan.file,{...f.options,persist}),/failed: synthetic full disk\. The previous image is healthy again/);
  assert.equal(f.containers.noticeos.Image,NEW);assert.equal(fs.readFileSync(previousFile,'utf8'),previous);assert.equal(fs.readFileSync(f.selectorFile,'utf8'),selector);
  assert.equal(fs.existsSync(path.join(f.parent,'stack-deploy/lock')),false);
});

test('uncertain or timed-out build retains its context and never changes services',async t=>{
  for(const throws of [true,false]) {
    const f=fixture(t);f.control.buildThrows=throws;f.control.buildTimeout=!throws;
    // The injected transport owns no actual child/build job, so the test may retire its context.
    t.after(()=>f.contexts.forEach(dir=>fs.rmSync(dir,{recursive:true,force:true})));
    await assert.rejects(f.build(),/context retained/);assert.equal(f.writes().length,0);
    assert.ok(f.contexts.every(dir=>fs.existsSync(dir)));
  }
});
test('an update refused for an unhealthy service names it, its logs, and for the app the database state',async t=>{
  const f=fixture(t);f.containers.noticeos.State={Status:'running',Health:{Status:'unhealthy'}};
  f.control.database={ok:false,line:'it is 1 migration behind this code; pnpm os:migrate -- --apply brings it up to date'};
  await assert.rejects(f.prepare(),/^Error: noticeos is running, unhealthy; an update needs every service running and healthy\. pnpm os:logs -- noticeos shows why\.\nThe database: it is 1 migration behind/);
  assert.ok(!f.calls.some(call=>call[0]==='build'));assert.equal(f.writes().length,0);
  f.containers.noticeos.State={Status:'running',Health:{Status:'healthy'}};f.containers.postgres.State={Status:'exited',Health:{Status:''}};
  await assert.rejects(f.prepare(),(error)=>/^postgres is exited; an update needs/.test(error.message)&&!/The database/.test(error.message));
});
test('a development image is built from the checkout as it is, showing Docker\'s output, with no source provenance',async t=>{
  const f=fixture(t);
  const built=await buildDevelopmentImage({...f.options,dockerHost:f.selector.dockerHost,platform:'linux/arm64'});
  assert.deepEqual(built,{image:NEW,platform:'linux/arm64'});
  const build=f.calls.find(call=>call[0]==='build');
  assert.ok(build.includes('cx.noticeos.image-kind=development-dependencies'));
  assert.ok(!build.some(word=>word.startsWith('org.opencontainers.image.revision=')),'never mistaken for an os:update image');
  assert.ok(build.some(word=>/^cx\.noticeos\.built-from=[a-f0-9]{40}(?:\+edits)?$/u.test(word)),'pnpm os:status can name the checkout it was built from');
  assert.ok(f.contexts.every(dir=>!fs.existsSync(dir)));
  f.control.buildFails=true;
  await assert.rejects(buildDevelopmentImage({...f.options,dockerHost:f.selector.dockerHost,platform:'linux/arm64'}),/Docker's output above says why/);
});
