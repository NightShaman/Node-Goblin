import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { CodexProcesses } from './lib/codex-process.mjs';
import { GatewayControllerListener } from './lib/controller-listener.mjs';
import { runProcess } from './lib/process-runner.mjs';
import { createProcessController, createOperationCorrelationStore } from '../server/index.mjs';

test('timer overflow and expired deadline rejected before spawn; signal not success',async()=>{
  const req={executable:process.execPath,args:['-e','']};
  const max=2147483647;
  for(const input of [{timeoutMs:max+1},{deadlineMs:max+1},{deadlineMs:0},{timeoutMs:1.5}])
    assert.throws(()=>runProcess({...req,...input},{now:()=>0}),/timeout_invalid|deadline_invalid/);
  const listener=new GatewayControllerListener();
  const status=outcome=>{
    listener.recordResponse('synthetic',{operationId:'op',method:'process.exec',startedAt:new Date().toISOString()},{ok:true,result:{outcome}});
    return listener.activity[0].terminalOutcome;
  };
  assert.equal(status(await runProcess({...req,timeoutMs:max,deadlineMs:max},{now:()=>0})),'completed');
  assert.equal(status('invalid'),'failed');
  assert.equal(status({type:'process.result',exitCode:0,signal:'SIGTERM'}),'failed');
  assert.equal(status({type:'process.result',exitCode:0,signal:'SIGTERM',cancelled:true}),'cancelled');
  assert.equal(status({type:'process.result',exitCode:0,signal:'SIGTERM',cancelled:true,timedOut:true}),'timed_out');
  assert.equal(status({type:'process.result',exitCode:null,signal:'SIGTERM'}),'failed');
  assert.equal(status({timedOut:true}),'timed_out');
  assert.equal(status({cancelled:true}),'cancelled');
  if(process.platform!=='win32') assert.equal(status(await runProcess({...req,args:['-e',`process.kill(process.pid,'SIGTERM')`]})),'failed');
});

for(const method of ['executeProcess','executeNativeFilesystem']) test(method+' releases only a fresh sole unsent reservation',async()=>{
  let records=[],onWrite,dispatch;
  const store=createOperationCorrelationStore({get:async()=>structuredClone(records),set:async(_,r)=>{records=structuredClone(r); onWrite?.();}});
  const offline=async()=>{throw Object.assign(new Error('gateway_not_connected'),{operationState:'not-started'});};
  const send=()=>dispatch();
  const controller=createProcessController({dispatchProcessExec:send,dispatchFilesystem:send,dispatchCancel:async()=>{}},{operationStore:store});
  const execute=(operationId,abortSignal)=>controller[method]({operationId,targetId:'fake',process:{command:'unused'},operation:{tool:'files_read',arguments:{filePath:'/synthetic'}}},{abortSignal});
  dispatch=offline;
  await assert.rejects(execute('fresh'),{operationState:'not-started'});
  assert.equal(await store.get('fresh'),null);
  const abort=new AbortController(); onWrite=()=>abort.abort();
  await assert.rejects(execute('cancel',abort.signal),{name:'AbortError',operationState:'not-started'});
  assert.equal(await store.get('cancel'),null); onWrite=null;
  dispatch=async()=>{throw Error('lost ack');};
  await assert.rejects(execute('lost'),/gateway_dispatch_failed/);
  dispatch=offline;
  await assert.rejects(execute('lost'),e=>e.operationState===undefined);
  assert.equal((await store.get('lost')).state,'dispatching');
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  dispatch=async()=>{started.resolve();await gate.promise;return offline();};
  const pending=execute('race'); await started.promise;
  dispatch=async()=>{throw Error('unknown');};
  await assert.rejects(execute('race'),/gateway_dispatch_failed/);
  gate.resolve();await assert.rejects(pending,e=>e.operationState===undefined);
  assert.equal((await store.get('race')).state,'dispatching');
});

test('private pipe pauses and drains >8 MiB with scalar continuity and owner fencing',{timeout:15000},async t=>{
  const pool=new CodexProcesses({executable:()=>process.execPath,spawnProcess:(exe,args,options)=>spawn(exe,['-e',`process.stdout.write('a'+'🚀'.repeat(2500000))`],options)});
  t.after(()=>pool.closeAll());
  const rpc=(action,connectionId='owner')=>pool.handle('codex.'+action,{operationId:'pressure',cwd:process.cwd()},{connectionId});
  await rpc('open');
  const entry=pool.sessions.get('pressure');
  for(let i=0;i<500 && !entry.paused;i++) await wait(5);
  assert.ok(entry.paused && entry.child.stdout.isPaused());
  await assert.rejects(rpc('read','foreign'),/owner/);
  let bytes=0;
  for(;;){
    assert.ok(entry.unread<=8388608);
    const page=await rpc('read');
    assert.ok(!/[\ud800-\udfff]/u.test(page.data));
    bytes+=Buffer.byteLength(page.data);
    if(page.done){assert.equal(page.exitCode,0);break;}
    if(!page.data) await wait(2);
  }
  assert.equal(bytes,10000001);
});

test('pressure lease, overflow and disconnect do not retain a blocked pipe',async t=>{
  const {EventEmitter}=await import('node:events');
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['stall','overflow','disconnect']) {
    let disposed=false;
    const child=Object.assign(new EventEmitter(),{stdin:new EventEmitter(),stderr:new EventEmitter(),
      stdout:Object.assign(new EventEmitter(),{pause(){},destroy(){disposed=true;}})});
    const pool=new CodexProcesses({executable:()=>process.execPath,spawnProcess:()=>child});
    const args={operationId:mode,cwd:process.cwd()},owner={connectionId:'owner'};
    await pool.handle('codex.open',args,owner);
    child.stdout.emit('data',Buffer.alloc(8*1024*1024,97));
    assert.equal(pool.sessions.get(mode).unread,8388608);
    if(mode==='stall') t.mock.timers.tick(60000);
    if(mode==='overflow') child.stdout.emit('data',Buffer.from('x'));
    if(mode==='disconnect') pool.closeAll();
    assert.equal(disposed,true);
    await assert.rejects(pool.handle('codex.read',args,owner),/codex_session_missing/);
  }
});
