import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkGameAccount,loginRole} from '../src/account-login.js';

test('renewal preserves account identity and cannot create a duplicate scheduler',()=>{
  const a={username:'one',gameUserId:11}, b={username:'two',gameUserId:22};
  const accounts=[a,b];
  assert.doesNotThrow(()=>checkGameAccount(accounts,a,'one',loginRole({user:{uid:'11'}})));
  assert.throws(()=>checkGameAccount(accounts,a,'two',22),/不能更换/);
  assert.throws(()=>checkGameAccount(accounts,a,'three',11),/不能更换/);
  assert.throws(()=>checkGameAccount(accounts,a,'one',22),/角色/);
  assert.throws(()=>checkGameAccount(accounts,a,'one',undefined),/角色/);
  assert.throws(()=>checkGameAccount(accounts,null,' TWO '),/已添加/);
  assert.throws(()=>checkGameAccount(accounts,null,'alias','22'),/已添加/);
  assert.doesNotThrow(()=>checkGameAccount(accounts,null,'three',33));
});

test('legacy name-only accounts may acquire their role ID, never an existing role',()=>{
  const a={username:'old'}, b={username:'two',gameUserId:22};
  assert.doesNotThrow(()=>checkGameAccount([a,b],a,'old',11));
  assert.throws(()=>checkGameAccount([a,b],a,'old',22),/已添加/);
  assert.throws(()=>checkGameAccount([a,b],a,'changed'),/不能更换/);
});
