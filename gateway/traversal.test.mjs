import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runFilesystem } from './lib/filesystem-runner.mjs';
import { boundCompletedOutcome } from './lib/output-frame.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'page-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root,'b'));
  for (const name of ['a','b/c','b/d','z','.hidden']) await fs.writeFile(path.join(root,name),name === 'a' ? 'miss' : '🚀hit\r\nhit\nhit');
  const call = (tool, args, parentRunId = 'r', signal) => runFilesystem({ tool, parentRunId, arguments: { dirPath: root, maxTraversalEntries: 1, ...args } }, { signal });
  return { root, call };
}
for (const tool of ['files_find','files_search']) test(`${tool}: empty first page, nested progress, no skips or duplicates`, async t => {
  const { call, root } = await fixture(t);
  const args = { query: 'hit', pattern: '**/d', maxMatches: 1 };
  const first = await call(tool,args);
  assert.deepEqual(first.matches ?? first.paths, []);
  assert.ok(first.nextCursor && first.hasMore);
  const resume = { ...args, cursor: first.nextCursor };
  for (const bad of [{ cursor: first.nextCursor+'x' },{ dirPath: path.join(root,'b') },{ maxDepth: 2 },{query:'miss',pattern:'**'}]) {
    assert.equal((await call(tool,{...resume,...bad})).ok,false);
  }
  assert.equal((await call(tool,resume,'another')).ok,false);
  assert.equal((await call(tool,resume,'r',AbortSignal.abort())).ok,false);
  const rows = [];
  let page = first;
  for (let i = 0; page.hasMore && i < 20; i++) {
    const cursor = page.nextCursor;
    page = await call(tool,{...args,cursor});
    assert.ok(page.ok,page.error);
    assert.notEqual(page.nextCursor,cursor);
    rows.push(...(page.matches ?? page.paths));
  }
  assert.equal(page.hasMore,false);
  if (tool === 'files_find') assert.deepEqual(rows,[path.join('b','d')]);
  else assert.deepEqual(rows.map(r=>[r.filePath,r.line]),[path.join('b','c'),path.join('b','d'),'z'].flatMap(p=>[1,2,3].map(n=>[p,n])));
  await fs.rename(path.join(root,'b'),path.join(root,'moved'));
  assert.equal((await call(tool,resume)).ok,false);
});
test('transport continuation resumes at pending line; mutation invalidates cursor',async t=>{
  const {call,root}=await fixture(t);
  const file=path.join(root,'a');
  await fs.writeFile(file,('hit'+'\0'.repeat(1000)+'\n').repeat(700));
  const args={query:'hit',maxMatches:1000};
  const page=boundCompletedOutcome(await call('files_search',args),{operationId:'op',requestId:'req'});
  assert.ok(page.nextCursor && page.matches.length>0 && page.matches.length<700);
  args.cursor=page.nextCursor;
  const next=await call('files_search',args);
  assert.equal(next.matches[0].line,page.matches.length+1);
  await fs.appendFile(file,'change');
  assert.equal((await call('files_search',args)).error,'traversal_cursor_stale');
});
test('cursor rejects changed method, owner, transport and cancellation during traversal', async t => {
  const {root}=await fixture(t);
  const args={dirPath:root,query:'hit',maxTraversalEntries:1,traversalScope:'owner'};
  const request={ tool:'files_search', arguments:args };
  args.cursor=(await runFilesystem(request,{transport:'original'})).nextCursor;
  assert.ok(args.cursor);
  for(const [r,transport] of [[request,'other'],[{ ...request,tool:'files_find' },'original'],[{ ...request,arguments:{ ...args,traversalScope:'other' } },'original']]) {
    assert.equal((await runFilesystem(r,{transport})).error,'traversal_cursor_invalid');
  }
  const controller=new AbortController();
  const pending=runFilesystem(request,{transport:'original',signal:controller.signal});
  controller.abort();
  assert.equal((await pending).ok,false);
});
