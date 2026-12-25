import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWinRateStore, WinRateService } from '../src/winrate.js';
import { winRateWorkerCount, setWinRateWorkerCap } from '../src/winrate-engine.js';
import { Pacer } from '../src/pacer.js';

const classes = ['blade_master','striker','nen_master','berserker','elementalist','crusader','asura','ranger','launcher'];
const roster = classes.map((cls, k) => ({ id: 9001 + k, cls, name: cls + '_1', level: 50, hp: 100 }));
const logger = { info() {}, warn() {}, error() {}, debug() {} };

function apiFor(meId) {
  const me = { id: meId, name: 'me' + meId };
  return {
    async get(p, params) {
      if (p === '/qpet/character') return { success: true, data: { user_id: me.id, nickname: me.name, stamina: 100 } };
      if (p === '/qpet/ranking') return { success: true, data: roster.filter((r) => r.cls === params.classId).map((r, i) => ({ user_id: r.id, rank_num: i + 1, pet_name: r.name, level: r.level })) };
      throw Error('unexpected get ' + p);
    },
    async post(p, body) {
      if (p === '/qpet/battle/prepare') {
        const target = roster.find((r) => r.id === body.targetUserId);
        const fighter = (x, hp) => ({ user_id: x.id, nickname: x.name, level: 50, str_attr: 10, agi_attr: 10, spd_attr: 10, max_hp: hp, weapons: [], skills: [] });
        return { success: true, data: { isPVE: false, meridianScene: 'pvp_duel', attacker: fighter(me, 100), defender: fighter(target, target.hp) } };
      }
      throw Error('unexpected post ' + p);
    },
  };
}

async function withService(fn, { meId = 1, engineRun } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tiantai-winrate-'));
  const store = await createWinRateStore({ file: path.join(dir, 'winrate.json'), logger });
  const account = {
    id: 'acc1', name: '测试号', api: apiFor(meId), signer: {}, hasSecrets: true,
    runtime: { territory: { winRateFilterEnabled: true, winRateMinPercent: 55, winRateAllowUnknown: false } },
  };
  const svc = new WinRateService({ account, store, logger });
  svc.speedPreset = () => ({ gap: 1, concurrency: 4, label: '测试' });
  svc.engine = { run: engineRun || (async () => ({ wins: 700, draws: 0, trials: 1000 })) };
  svc.engineReady = true;
  svc.engineVersion = 'engine-v1';
  const waitJob = async () => { while (svc.job) await new Promise((r) => setTimeout(r, 5)); };
  try { await fn({ svc, store, waitJob }); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
}

test('胜率记录带引擎版本，官网换版后旧结果判为过期并可重算', async () => {
  await withService(async ({ svc, waitJob }) => {
    await svc.startJob('ranks');
    await svc.startJob('profiles');
    await svc.startJob('calc');
    await waitJob();
    assert.equal(svc.summary().counts.computed, 9);
    assert.equal(svc.scores['9001'][5], 'engine-v1');
    svc.engineVersion = 'engine-v2';
    svc.invalidate();
    assert.equal(svc.summary().counts.computed, 0, '引擎换版后应全部过期');
    assert.equal(svc.decide('blade_master_1').state, 'stale');
    await svc.startJob('calc');
    await waitJob();
    assert.equal(svc.summary().counts.computed, 9, '按新版本重算后恢复有效');
    assert.equal(svc.scores['9001'][5], 'engine-v2');
  });
});

test('两阶段粗筛可配置：开启时先粗筛并记录场次，关闭时固定 1000 场', async () => {
  const calls = [];
  await withService(async ({ svc, waitJob }) => {
    await svc.startJob('ranks');
    await svc.startJob('profiles');
    await svc.updateSettings({ quickTrials: 200 });
    svc.engine = { run: async (input, options) => { calls.push(options); return { wins: 140, draws: 0, trials: options.quick }; } };
    await svc.startJob('calc');
    await waitJob();
    assert.equal(calls[0].quick, 200);
    assert.equal(calls[0].trials, 1000);
    assert.equal(calls[0].threshold, 55, '阈值与抢地盘一致');
    assert.equal(svc.scores['9001'][6], 200, '记录实际场次');
    await svc.updateSettings({ quickTrials: 0 });
    await svc.startJob('calc');
    await waitJob();
    assert.equal(calls[calls.length - 1].quick, 0, '关闭后固定 1000 场');
  });
});

test('按玩家 ID 匹配胜率，同名玩家的昵称兜底不误判', async () => {
  await withService(async ({ svc, waitJob }) => {
    await svc.startJob('ranks');
    await svc.startJob('profiles');
    await svc.startJob('calc');
    await waitJob();
    svc.scores['9002'][0] = 100;
    svc.invalidate();
    assert.equal(svc.decide('striker_1', '9002').rate, 10, '按 ID 命中该 ID 的胜率');
    assert.equal(svc.decide('striker_1', '9001').rate, 70, '另一个 ID 命中自己的胜率');
  });
});

test('真实胜负回灌：样本足够且偏差过大时清结果并告警', async () => {
  await withService(async ({ svc, waitJob }) => {
    await svc.startJob('ranks');
    await svc.startJob('profiles');
    await svc.startJob('calc');
    await waitJob();
    for (let i = 0; i < 25; i += 1) svc.recordOutcome({ id: '9001', name: 'blade_master_1', won: i < 5 });
    assert.equal(svc.summary().outcomes.samples, 25);
    assert.equal(svc.summary().outcomes.wins, 5);
    assert.equal(svc.scores['9001'], undefined, '偏差过大应清掉模拟结果');
    assert.equal(svc.data.alerts.length, 1);
    assert.match(svc.data.alerts[0].text, /偏差/);
  });
});

test('限频预算：写请求在途时后台读让路', () => {
  const pacer = new Pacer({ readGapMs: 10 });
  assert.equal(pacer.readBlocked(), false);
  pacer.noteWriteIntent();
  assert.equal(pacer.readBlocked(), true);
  pacer.releaseWriteIntent();
  assert.equal(pacer.readBlocked(), false);
  pacer.noteRateLimit();
  assert.equal(pacer.readBlocked(), true, '限频冷却期间读让路');
  pacer.resetRateLimit();
  assert.equal(pacer.readBlocked(), false);
});

test('批量重算时全局线程上限生效', () => {
  const before = winRateWorkerCount(0);
  setWinRateWorkerCap(1);
  assert.equal(winRateWorkerCount(0), 1);
  assert.equal(winRateWorkerCount(4), 1);
  setWinRateWorkerCap(0);
  assert.equal(winRateWorkerCount(0), before);
});
