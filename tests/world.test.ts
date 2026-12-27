/**
 * The bridge half of the pack: what DSH progress becomes, what the bot may send back, and which of
 * the person's lines the bridge must not echo.
 *
 * The Host is a real socket speaking the other package's frames; the event store is the shared
 * `FakeHost`, so a notice is asserted where Core would see it rather than where this World put it.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { FATFISH_DEFAULTS } from '../src/config.ts';
import { FatfishWorld } from '../src/world.ts';
import { FakeHost } from './helpers/fake-host.ts';

const running: Array<{ world: FatfishWorld; http: Server; wss: WebSocketServer }> = [];

afterEach(async () => {
  for (const entry of running.splice(0)) {
    await entry.world.stop();
    entry.wss.close();
    await new Promise<void>((done) => entry.http.close(() => done()));
  }
});

/** A DSH Host on its own port; `after` runs for every frame the pet sends. */
async function withHost(after?: (socket: WebSocket, frame: Record<string, unknown>) => void, cfg: Record<string, unknown> = {}): Promise<{ world: FatfishWorld; host: FakeHost; fromPet: Array<Record<string, unknown>> }> {
  const wss = new WebSocketServer({ noServer: true });
  const http = createServer();
  const fromPet: Array<Record<string, unknown>> = [];
  http.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as Record<string, unknown>;
        fromPet.push(frame);
        if (frame.t === 'hello') ws.send(JSON.stringify({ t: 'ready', v: 1, session: 'session-9', cwd: '/w', model: 'deepseek-flash' }));
        after?.(ws, frame);
      });
    });
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()));
  const { port } = http.address() as AddressInfo;
  const host = new FakeHost();
  const world = new FatfishWorld({ cfg: { url: `ws://127.0.0.1:${port}/coopanion/pet`, ...cfg } as never, discover: false });
  running.push({ world, http, wss });
  await world.start(host as never);
  await until(() => world.state().connected === true);
  return { world, host, fromPet };
}

/** Waits until `check` holds, or fails the test. */
async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('condition never held');
}

/** The texts of the notices this World pushed. */
const notices = (host: FakeHost): string[] => host.events.filter((e: EventEnvelope) => e.source === 'fatfish').map((e: EventEnvelope) => e.text);

describe('what DSH progress becomes', () => {
  it('is one notice per finished turn by default', async () => {
    const { host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      for (const notice of [
        { t: 'turn-start', turn: 7 },
        { t: 'tool', name: 'read', detail: '{"path":"a.ts"}' },
        { t: 'tool', name: 'write', detail: '{"path":"b.ts"}' },
        { t: 'reply', turn: 7, text: '做完了' },
        { t: 'turn-end', turn: 7, reason: 'completed' },
      ]) socket.send(JSON.stringify(notice));
    });
    await until(() => notices(host).length >= 1);
    await new Promise((done) => setTimeout(done, 120));
    expect(notices(host)).toHaveLength(1);
    const text = notices(host)[0];
    expect(text).toContain('第 7 轮结束（completed）');
    expect(text).toContain('做完了');
    expect(text).toContain('本轮调用 2 次工具');
    expect(text).not.toContain('调用工具 read');
  });

  it('is one notice per frame when notify is all', async () => {
    const { host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      for (const notice of [
        { t: 'turn-start', turn: 7 },
        { t: 'tool', name: 'read', detail: '{"path":"a.ts"}' },
        { t: 'reply', turn: 7, text: '做完了' },
        { t: 'turn-end', turn: 7, reason: 'completed' },
      ]) socket.send(JSON.stringify(notice));
    }, { notify: 'all' });
    await until(() => notices(host).length >= 4);
    const text = notices(host).join('\n');
    expect(text).toContain('第 7 轮开始');
    expect(text).toContain('调用工具 read');
    expect(text).toContain('做完了');
    expect(text).toContain('第 7 轮结束（completed）');
  });

  it('only passes approvals, questions and errors when notify is decisions', async () => {
    const { world, host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      for (const notice of [
        { t: 'turn-start', turn: 8 },
        { t: 'tool', name: 'read', detail: '{"path":"a.ts"}' },
        { t: 'reply', turn: 8, text: '做完了' },
        { t: 'turn-end', turn: 8, reason: 'completed' },
        { t: 'approval', name: 'write', reason: 'outside the workspace' },
        { t: 'question', text: '要不要继续？' },
        { t: 'error', text: '模型超时' },
      ]) socket.send(JSON.stringify(notice));
    }, { notify: 'decisions' });
    await until(() => notices(host).length >= 3);
    // The dropped frames get the same grace the `results` fallback timer would have used.
    await new Promise((done) => setTimeout(done, 250));
    expect(notices(host)).toHaveLength(3);
    const text = notices(host).join('\n');
    expect(text).toContain('批准 write');
    expect(text).toContain('要不要继续？');
    expect(text).toContain('出错：模型超时');
    expect(text).not.toContain('轮开始');
    expect(text).not.toContain('轮结束');
    expect(text).not.toContain('做完了');
    // Nothing was held, so no later fallback timer can wake the bot with this turn.
    expect((world as unknown as { turnPending: unknown }).turnPending).toBeNull();
  });

  it('drops a reply held under results when the level switches to decisions with no frames', async () => {
    const { world, host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'turn-start', turn: 9 }));
      socket.send(JSON.stringify({ t: 'reply', turn: 9, text: '还没收尾' }));
    });
    await until(() => (world as unknown as { turnPending: unknown }).turnPending !== null);
    // A hot switch (the config section is live) with no further frame: the fallback timer that
    // `results` armed must not post a turn notice the new level forbids.
    (world as unknown as { opts: { cfg: Record<string, unknown> } }).opts.cfg.notify = 'decisions';
    await new Promise((done) => setTimeout(done, 5300));
    expect(notices(host)).toHaveLength(0);
  }, 8000);

  it('stays silent in the one-way mode', async () => {
    const { host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      for (const notice of [
        { t: 'turn-start', turn: 7 },
        { t: 'tool', name: 'read' },
        { t: 'reply', turn: 7, text: '做完了' },
        { t: 'turn-end', turn: 7, reason: 'completed' },
        { t: 'approval', name: 'write', reason: '' },
      ]) socket.send(JSON.stringify(notice));
    }, { notify: 'off' });
    await new Promise((done) => setTimeout(done, 200));
    expect(notices(host)).toHaveLength(0);
  });

  it('is a notice even when DSH is waiting on the person', async () => {
    const { host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'approval', name: 'write', reason: 'outside the workspace' }));
      socket.send(JSON.stringify({ t: 'question', text: '要不要继续？' }));
    });
    await until(() => notices(host).length >= 2);
    expect(notices(host).join('\n')).toContain('批准 write');
    expect(notices(host).join('\n')).toContain('要不要继续？');
  });
});

describe('a line the bot hands to DSH', () => {
  it('goes out on the socket and its receipt says it arrived', async () => {
    const { world, fromPet } = await withHost((socket, frame) => {
      if (frame.t === 'say') socket.send(JSON.stringify({ t: 'accepted', id: frame.id }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_send')!;
    await until(() => fromPet.length >= 1);
    expect(await tool.handler({ text: '帮我看下构建' }, {} as never)).toBe('已交给 DSH。');
    expect(fromPet.find((f) => f.t === 'say')).toMatchObject({ text: '帮我看下构建' });
  });

  it('reports the refusal instead of pretending it arrived', async () => {
    const { world } = await withHost((socket, frame) => {
      if (frame.t === 'say') socket.send(JSON.stringify({ t: 'refused', id: frame.id, reason: 'no conversation is open on the DSH side' }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_send')!;
    expect(await tool.handler({ text: 'hi' }, {} as never)).toBe('没有交给 DSH：no conversation is open on the DSH side');
  });

  it('fails with a receipt instead of a crash when the bridge is switched off', async () => {
    const host = new FakeHost();
    const world = new FatfishWorld({ cfg: { url: 'ws://127.0.0.1:1/coopanion/pet', bridgeEnabled: false } as never });
    await world.start(host as never);
    const tool = world.tools().find((t) => t.name === 'dsh_send')!;
    expect(await tool.handler({ text: 'hi' }, {} as never)).toBe('没有交给 DSH：（DSH 未连接）');
    expect(world.envPromptVars()['dsh.status']).toBe('off');
    await world.stop();
  });

  it('names the conversation the person pinned, so the Host cannot quietly fall back', async () => {
    const { world, fromPet } = await withHost((socket, frame) => {
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'picked', session: 'session-old' }));
      if (frame.t === 'say') socket.send(JSON.stringify({ t: 'accepted', id: frame.id, session: 'session-old' }));
    });
    const pick = world.tools().find((t) => t.name === 'dsh_pick_session')!;
    expect(await pick.handler({ session: 'session-old' }, {} as never)).toContain('session-old');
    const send = world.tools().find((t) => t.name === 'dsh_send')!;
    // The receipt names the conversation that took the line, so the bot can see its aim held.
    expect(await send.handler({ text: '在这边说' }, {} as never)).toBe('已交给 DSH（会话 session-old）。');
    expect(fromPet.find((f) => f.t === 'say')).toMatchObject({ text: '在这边说', session: 'session-old' });
  });

  it('passes on the reason a stale target was refused, so the bot can re-aim', async () => {
    const rows = [{ id: 'session-9', cwd: '/w', model: 'deepseek-flash', owner: true, pinned: false, subagent: false }];
    const { world } = await withHost((socket, frame) => {
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'picked', session: 'session-gone' }));
      if (frame.t === 'say') {
        socket.send(JSON.stringify({
          t: 'refused',
          id: frame.id,
          reason: 'conversation session-gone is no longer open',
          code: 'stale-session',
          sessions: rows,
        }));
      }
    });
    const pick = world.tools().find((t) => t.name === 'dsh_pick_session')!;
    await pick.handler({ session: 'session-gone' }, {} as never);
    const send = world.tools().find((t) => t.name === 'dsh_send')!;
    expect(await send.handler({ text: 'hi' }, {} as never))
      .toBe('没有交给 DSH：conversation session-gone is no longer open');
    // The refusal's list is kept in hand, so dsh_sessions answers from it without another round trip.
    expect((world as unknown as { client: { knownSessions(): unknown } }).client.knownSessions()).toEqual(rows);
  });
});

describe('the conversations the bot can see', () => {
  it('lists every open one by the title the person knows it by', async () => {
    // An id and a directory cannot say what a conversation is about, so a bot holding only those
    // guesses — and a guess is how a line lands in the wrong window. DSH keeps the title in the
    // log; connector 0.2.22 passes it along as `title`.
    const { world, fromPet } = await withHost((socket, frame) => {
      if (frame.t !== 'list-sessions') return;
      socket.send(JSON.stringify({
        t: 'session-list',
        pinned: false,
        owner: 'session-9',
        sessions: [
          { id: 'session-9', cwd: '/w', title: '修复桌宠会话错发', model: 'deepseek-flash', owner: true, pinned: false, subagent: false },
          { id: 'session-old', cwd: '/w/fish', title: '鱼的语料整理', model: 'hy4free', owner: false, pinned: false, subagent: false },
          { id: 'session-sub', cwd: '/w', title: '子任务', model: 'm', owner: false, pinned: false, subagent: true },
        ],
      }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_sessions')!;
    const receipt = await tool.handler({}, {} as never);
    expect(fromPet.some((f) => f.t === 'list-sessions')).toBe(true);
    expect(receipt).toContain('修复桌宠会话错发  session-9  /w  （默认送到这里）');
    expect(receipt).toContain('鱼的语料整理  session-old  /w/fish');
    // A subagent is not a conversation the person can talk in.
    expect(receipt).not.toContain('session-sub');
  });

  it('says so when a conversation has no title yet', async () => {
    // A conversation nobody has spoken in is not named by DSH, and a Host older than 0.2.22 sends
    // no title at all; both must read as "untitled" rather than as a different conversation.
    const { world } = await withHost((socket, frame) => {
      if (frame.t !== 'list-sessions') return;
      socket.send(JSON.stringify({
        t: 'session-list',
        pinned: false,
        sessions: [{ id: 'session-new', cwd: '/w', model: 'm', owner: true, pinned: false, subagent: false }],
      }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_sessions')!;
    const receipt = (await tool.handler({}, {} as never)) as string;
    expect(receipt).toContain('（还没起名）  session-new  /w  （默认送到这里）');
  });

  it('keeps its own aim apart from where the Host would land a line', async () => {
    // The person spoke in session-9, so the Host's owner moved there, but this bot is still aimed
    // at session-old. Marking both as "current" is what made it announce the wrong one as its own
    // target — the two marks must be distinguishable, and neither may claim the other's row.
    const { world } = await withHost((socket, frame) => {
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'picked', session: 'session-old' }));
      if (frame.t === 'list-sessions') {
        socket.send(JSON.stringify({
          t: 'session-list',
          pinned: true,
          owner: 'session-9',
          sessions: [
            { id: 'session-9', cwd: '/w', title: '修复桌宠会话错发', model: 'deepseek-flash', owner: true, pinned: false, subagent: false },
            { id: 'session-old', cwd: '/w/fish', title: '鱼的语料整理', model: 'hy4free', owner: false, pinned: true, subagent: false },
          ],
        }));
      }
    });
    const pick = world.tools().find((t) => t.name === 'dsh_pick_session')!;
    await pick.handler({ session: 'session-old' }, {} as never);
    const tool = world.tools().find((t) => t.name === 'dsh_sessions')!;
    const receipt = (await tool.handler({}, {} as never)) as string;
    expect(receipt).toContain('修复桌宠会话错发  session-9  /w  （默认送到这里）');
    expect(receipt).toContain('鱼的语料整理  session-old  /w/fish  （你就指着这里）');
    // The aim mark belongs to the pinned row only, and the current mark to the Host's owner only.
    expect(receipt.match(/（你就指着这里）/g)).toHaveLength(1);
    expect(receipt.match(/（默认送到这里）/g)).toHaveLength(1);
  });

  it('marks one row as both aim and landing when the Host pinned the same session', async () => {
    // What the person saw in a live run: dsh_pick_session on the session the Host already owned
    // made the connector report that row as owner AND pinned, and the list then showed neither
    // "（默认送到这里）" anywhere — it read as if nothing would land anywhere without a pin.
    const { world } = await withHost((socket, frame) => {
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'picked', session: 'session-9' }));
      if (frame.t === 'list-sessions') {
        socket.send(JSON.stringify({
          t: 'session-list',
          pinned: true,
          owner: 'session-9',
          sessions: [
            { id: 'session-9', cwd: '/w', title: '修复桌宠会话错发', model: 'deepseek-flash', owner: true, pinned: true, subagent: false },
            { id: 'session-old', cwd: '/w/fish', title: '鱼的语料整理', model: 'hy4free', owner: false, pinned: false, subagent: false },
          ],
        }));
      }
    });
    const pick = world.tools().find((t) => t.name === 'dsh_pick_session')!;
    await pick.handler({ session: 'session-9' }, {} as never);
    const tool = world.tools().find((t) => t.name === 'dsh_sessions')!;
    const receipt = (await tool.handler({}, {} as never)) as string;
    expect(receipt).toContain('修复桌宠会话错发  session-9  /w  （你就指着这里） （默认送到这里） （已固定）');
    expect(receipt).toContain('鱼的语料整理  session-old  /w/fish');
    expect(receipt.match(/（默认送到这里）/g)).toHaveLength(1);
    expect(receipt.match(/（你就指着这里）/g)).toHaveLength(1);
  });

  it('says which conversations are working right now', async () => {
    // "still thinking" and "never answered" look identical to a bot that cannot see this, and the
    // honest response to each is the opposite: wait, or hand the line over again.
    const { world } = await withHost((socket, frame) => {
      if (frame.t !== 'list-sessions') return;
      socket.send(JSON.stringify({
        t: 'session-list',
        pinned: false,
        owner: 'session-9',
        sessions: [
          { id: 'session-9', cwd: '/w', title: '修复桌宠会话错发', model: 'm', running: true, owner: true, pinned: false, subagent: false },
          { id: 'session-old', cwd: '/w/fish', title: '鱼的语料整理', model: 'm', running: false, owner: false, pinned: false, subagent: false },
        ],
      }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_sessions')!;
    const receipt = (await tool.handler({}, {} as never)) as string;
    expect(receipt).toContain('修复桌宠会话错发  session-9  /w  （默认送到这里） （正在跑）');
    expect(receipt).toContain('鱼的语料整理  session-old  /w/fish  （空闲）');
  });

  it('shows no state at all when the Host cannot say', async () => {
    // Absent is not idle. A Host older than connector 0.2.23 sends no `running`, and printing
    // "（空闲）" on its behalf would promise a free conversation nobody has checked.
    const { world } = await withHost((socket, frame) => {
      if (frame.t !== 'list-sessions') return;
      socket.send(JSON.stringify({
        t: 'session-list',
        pinned: false,
        sessions: [{ id: 'session-9', cwd: '/w', model: 'm', owner: true, pinned: false, subagent: false }],
      }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_sessions')!;
    const receipt = (await tool.handler({}, {} as never)) as string;
    expect(receipt).not.toContain('（正在跑）');
    expect(receipt).not.toContain('（空闲）');
  });

  it('says there is nothing to speak into when the list is empty', async () => {
    const { world } = await withHost((socket, frame) => {
      if (frame.t === 'list-sessions') socket.send(JSON.stringify({ t: 'session-list', pinned: false, sessions: [] }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_sessions')!;
    expect(await tool.handler({}, {} as never)).toBe('DSH 里没有开着的会话——先新建一个再说话。');
  });
});

describe('a conversation the bot starts in a named workspace', () => {
  it('carries the workspace request and reports where it landed', async () => {
    const { world, fromPet } = await withHost((socket, frame) => {
      if (frame.t === 'new') socket.send(JSON.stringify({ t: 'created', id: frame.id, session: 'session-10', workspace: '/w/fish' }));
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'picked', session: 'session-10' }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_new_session')!;
    const receipt = await tool.handler({ workspace: '/w/fish' }, {} as never);
    expect(fromPet.find((f) => f.t === 'new')).toMatchObject({ workspace: '/w/fish' });
    expect(receipt).toBe('已在 DSH 新建会话 session-10（工作区 /w/fish），之后的话都会送到那里。');
    expect(world.state().session).toBe('session-10');
  });

  it('says the workspace could not be confirmed when the Host does not report it', async () => {
    const { world } = await withHost((socket, frame) => {
      if (frame.t === 'new') socket.send(JSON.stringify({ t: 'created', id: frame.id, session: 'session-10' }));
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'picked', session: 'session-10' }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_new_session')!;
    expect(await tool.handler({ workspace: '/w/fish' }, {} as never))
      .toBe('会话 session-10 建好了，但这个版本的 DSH 插件不回报工作区，无法确认它建在你指定的地方。');
  });

  it('makes the new session the target of the next line, even over an older pin (issue #24)', async () => {
    const { world, fromPet } = await withHost((socket, frame) => {
      if (frame.t === 'new') socket.send(JSON.stringify({ t: 'created', id: frame.id, session: 'session-new' }));
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'picked', session: frame.session }));
      if (frame.t === 'say') socket.send(JSON.stringify({ t: 'accepted', id: frame.id, session: frame.session ?? 'session-old' }));
    });
    await world.tools().find((t) => t.name === 'dsh_pick_session')!.handler({ session: 'session-old' }, {} as never);
    await world.tools().find((t) => t.name === 'dsh_new_session')!.handler({}, {} as never);
    await world.tools().find((t) => t.name === 'dsh_send')!.handler({ text: '第一句' }, {} as never);
    expect(fromPet.filter((f) => f.t === 'say').at(-1)).toMatchObject({ session: 'session-new' });
  });

  it('admits it when the new session could not be made the target', async () => {
    const { world } = await withHost((socket, frame) => {
      if (frame.t === 'new') socket.send(JSON.stringify({ t: 'created', id: frame.id, session: 'session-new' }));
      if (frame.t === 'pick') socket.send(JSON.stringify({ t: 'refused', reason: 'no such open conversation' }));
    });
    const receipt = await world.tools().find((t) => t.name === 'dsh_new_session')!.handler({}, {} as never);
    expect(receipt).toContain('没能把它设为说话目标');
  });

  it('lists the workspaces the Host offers', async () => {
    const { world } = await withHost((socket, frame) => {
      if (frame.t !== 'list-workspaces') return;
      socket.send(JSON.stringify({
        t: 'workspace-list',
        workspaces: [
          { id: 'ws-fish', path: '/w/fish', sessions: 2, owner: true },
          { id: 'ws-other', path: '/w/other', sessions: 0, owner: false },
        ],
      }));
    });
    const tool = world.tools().find((t) => t.name === 'dsh_workspaces')!;
    const receipt = await tool.handler({}, {} as never);
    expect(receipt).toContain('/w/fish  id=ws-fish  open=2  (current)');
    expect(receipt).toContain('/w/other  id=ws-other  open=0');
  });
});

describe('what the bot reads about DSH', () => {
  it('says which conversation it is bridged to', async () => {
    const { world } = await withHost();
    expect(world.envPromptVars()['dsh.status']).toContain('session-9');
    expect(world.envPromptVars()['dsh.status']).toContain('deepseek-flash');
  });
});

describe('the person\'s own lines', () => {
  it('stop the read-aloud when spoken, and a typed line leaves it alone (issue #25)', async () => {
    const { world, host, fromPet } = await withHost();
    let hushed = 0;
    (world as unknown as { speaker: unknown }).speaker = {
      hush: () => { hushed++; },
      speak: async () => {},
      stop: async () => {},
    };
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '打一句', meta: { via: 'chat', text: '打一句' } } as never);
    await until(() => fromPet.some((f) => f.t === 'say'));
    expect(hushed).toBe(0);
    await host.pushEvent({ type: 'desktop-pet.speech', source: 'desktop-pet', ts: new Date().toISOString(), text: '[voice] 说一句', meta: { via: 'voice', text: '说一句' } } as never);
    await until(() => hushed > 0);
  });

  it('are relayed to DSH', async () => {
    const { host, fromPet } = await withHost();
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '你帮我看看', meta: { via: 'chat', text: '你帮我看看' } } as never);
    await until(() => fromPet.some((f) => f.t === 'say'));
    expect(fromPet.find((f) => f.t === 'say')).toMatchObject({ text: '你帮我看看' });
  });

  it('are followed by a notice that the bridge already carried them', async () => {
    const { host, fromPet } = await withHost((socket, frame) => {
      if (frame.t === 'say') socket.send(JSON.stringify({ t: 'accepted', id: frame.id }));
    });
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '你帮我看看', meta: { via: 'chat', text: '你帮我看看' } } as never);
    await until(() => fromPet.some((f) => f.t === 'say'));
    await until(() => notices(host).some((text: string) => text.includes('不必再转一次')));
    expect(notices(host).join('\n')).toContain('你帮我看看');
  });

  it('are not handed over again after a restart, which reads only newer lines', async () => {
    const { world, host, fromPet } = await withHost((socket, frame) => {
      if (frame.t === 'say') socket.send(JSON.stringify({ t: 'accepted', id: frame.id }));
    });
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '重启前的一句', meta: { via: 'chat', text: '重启前的一句' } } as never);
    await until(() => fromPet.some((f) => f.t === 'say'));
    await until(() => notices(host).some((text: string) => text.includes('不必再转一次')));

    await world.stop();
    const restarted = new FatfishWorld({ cfg: { url: world.state().url as string }, discover: false } as never);
    await restarted.start(host as never);
    await until(() => restarted.state().connected === true);
    // two full scan cycles: the restart starts at the newest event, so the old line
    // had every chance to be handed over again if the restart re-read it
    await new Promise((done) => setTimeout(done, 4600));
    expect(fromPet.filter((f) => f.t === 'say')).toHaveLength(1);
    await restarted.stop();
  });

  it('stay with the pet when the bridge is told not to relay them', async () => {
    const { host, fromPet } = await withHost(undefined, { relayPerson: false });
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '只跟 Coo 说的', meta: { via: 'chat', text: '只跟 Coo 说的' } } as never);
    // a full scan cycle, to prove the relay guard held
    await new Promise((done) => setTimeout(done, 2600));
    expect(fromPet.some((f) => f.t === 'say')).toBe(false);
  });

  it('are not echoed back when DSH was the one who said them', async () => {
    const { host, fromPet } = await withHost();
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '来自 DSH', meta: { via: 'dsh', relayed: true, text: '来自 DSH' } } as never);
    // give the scan a full cycle to prove it stayed quiet
    await new Promise((done) => setTimeout(done, 2600));
    expect(fromPet.some((f) => f.t === 'say')).toBe(false);
  });
});

describe('the pet\'s own lines (relayPet)', () => {
  it('are carried to DSH silently, with no receipt the bot could comment on', async () => {
    const { host, fromPet } = await withHost(undefined, { relayPet: true });
    await host.pushEvent({
      type: 'desktop-pet.self',
      source: 'desktop-pet',
      ts: new Date().toISOString(),
      text: '我自己说的',
      meta: { kind: 'say', beats: [{ text: '我自己说的' }] },
    } as never);
    await until(() => fromPet.some((f) => f.t === 'say'));
    expect(fromPet.find((f) => f.t === 'say')).toMatchObject({ text: '我自己说的' });
    // a full scan cycle later, still no receipt: the bot has nothing to re-send here
    await new Promise((done) => setTimeout(done, 400));
    expect(notices(host)).toHaveLength(0);
  });

  it('stay local when relayPet is off', async () => {
    const { host, fromPet } = await withHost(undefined, { relayPet: false });
    await host.pushEvent({
      type: 'desktop-pet.self',
      source: 'desktop-pet',
      ts: new Date().toISOString(),
      text: '我自己说的',
      meta: { kind: 'say', beats: [{ text: '我自己说的' }] },
    } as never);
    await new Promise((done) => setTimeout(done, 400));
    expect(fromPet.some((f) => f.t === 'say')).toBe(false);
  });
});

describe('what the bot is told about handing a line over', () => {
  it('is that the person\'s lines are its own to carry when relaying them is off', async () => {
    const { world } = await withHost(undefined, { relayPerson: false });
    const tool = world.tools().find((t) => t.name === 'dsh_send')!;
    expect(tool.description).toContain('do not reach DSH on their own');
  });
});

describe('when the bridge cannot connect', () => {
  /**
   * These two own the exact address, so the loopback fallback is off: with it on, a Host already
   * running on the developer's machine would answer the sweep before the listener this test starts,
   * and the assertions would be about that Host instead.
   */
  /** A port nothing listens on yet; the DSH Host may arrive late on it. */
  async function freePort(): Promise<number> {
    const srv = createServer();
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const port = (srv.address() as AddressInfo).port;
    await new Promise<void>((done) => srv.close(() => done()));
    return port;
  }

  it('queues lines during the grace window and hands them over when DSH arrives late', async () => {
    const port = await freePort();
    const host = new FakeHost();
    const world = new FatfishWorld({ cfg: { url: `ws://127.0.0.1:${port}/coopanion/pet` }, discover: false } as never);
    await world.start(host as never);
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '迟到前的一句', meta: { via: 'chat', text: '迟到前的一句' } } as never);
    await until(() => (world as unknown as { pending: Array<{ text: string }> }).pending.length === 1);
    expect(notices(host)).toHaveLength(0); // still inside the grace window: nothing dropped, nothing announced

    // DSH shows up on the very port the retry loop keeps circling
    const wss = new WebSocketServer({ noServer: true });
    const http = createServer();
    const fromPet: Array<Record<string, unknown>> = [];
    http.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          fromPet.push(frame);
          if (frame.t === 'hello') ws.send(JSON.stringify({ t: 'ready', v: 1, session: 'session-late', cwd: '/w', model: 'deepseek-flash' }));
          if (frame.t === 'say') ws.send(JSON.stringify({ t: 'accepted', id: frame.id }));
        });
      });
    });
    await new Promise<void>((done) => http.listen(port, '127.0.0.1', () => done()));
    await until(() => world.state().connected === true, 6000);
    await until(() => fromPet.some((f) => f.t === 'say'));
    expect(fromPet.find((f) => f.t === 'say')).toMatchObject({ text: '迟到前的一句' });
    await world.stop();
    wss.close();
    await new Promise<void>((done) => http.close(() => done()));
  });

  it('lets lines go silently once the grace window has passed and no DSH has ever shown up', async () => {
    const port = await freePort();
    const host = new FakeHost();
    const world = new FatfishWorld({ cfg: { url: `ws://127.0.0.1:${port}/coopanion/pet` }, discover: false } as never);
    await world.start(host as never);
    // the grace window has passed and the bridge has never connected: a voice-only setup
    (world as unknown as { graceUntil: number }).graceUntil = Date.now() - 1;
    await host.pushEvent({ type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '没人听的一句', meta: { via: 'chat', text: '没人听的一句' } } as never);
    // a full scan cycle plus a bit: the line was neither queued nor turned into a notice
    await new Promise((done) => setTimeout(done, 2600));
    expect((world as unknown as { pending: Array<unknown> }).pending).toHaveLength(0);
    expect(notices(host)).toHaveLength(0);
    await world.stop();
  });
});

describe('the remembered Host port', () => {
  /** A Host that greets a pet on a port of its own; only the greeting matters here. */
  async function hostOnFreePort(): Promise<{ port: number; close: () => Promise<void> }> {
    const wss = new WebSocketServer({ noServer: true });
    const http = createServer();
    http.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          if (frame.t === 'hello') ws.send(JSON.stringify({ t: 'ready', v: 1, session: 'session-cached', cwd: '/w', model: 'deepseek-flash' }));
        });
      });
    });
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()));
    const { port } = http.address() as AddressInfo;
    return {
      port,
      close: async () => {
        wss.close();
        await new Promise<void>((done) => http.close(() => done()));
      },
    };
  }

  it('is dialled before a configured URL that no longer answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fatfish-cache-'));
    const host = await hostOnFreePort();
    try {
      writeFileSync(join(dir, 'fatfish-bridge.json'), JSON.stringify({ lastGoodPort: host.port, seenAt: Date.now() }));
      const world = new FatfishWorld({
        cfg: { url: 'ws://127.0.0.1:1/coopanion/pet' },
        stateDir: dir,
        discover: false,
      } as never);
      await world.start(new FakeHost() as never);
      await until(() => world.state().connected === true);
      expect(world.state().url).toBe(`ws://127.0.0.1:${host.port}/coopanion/pet`);
      await world.stop();
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the discovered address while the next sweep is still cooling down (issue #19)', async () => {
    // Regression for the reconnect complaint: a dropped socket cleared the hint before the pacing
    // check, so every retry dialled the configured URL while the sweep that would have re-found
    // the same port was held off by the cooldown. A same-port reconnect therefore waited it out.
    const world = new FatfishWorld({ cfg: { url: 'ws://127.0.0.1:1/coopanion/pet' }, discover: false } as never);
    const priv = world as unknown as {
      host: unknown;
      running: boolean;
      connected: boolean;
      discoveredUrl: string | null;
      nextSweepAt: number;
      rediscover(force?: boolean): Promise<void>;
    };
    const hint = 'ws://127.0.0.1:54321/coopanion/pet';
    priv.host = {};
    priv.running = true;
    priv.connected = false;
    priv.discoveredUrl = hint;
    priv.nextSweepAt = Date.now() + 20_000;
    await priv.rediscover();
    expect(priv.discoveredUrl).toBe(hint);
  });

  it('is written once the Host answers, so the next start can skip the sweep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fatfish-cache-'));
    const host = await hostOnFreePort();
    try {
      const world = new FatfishWorld({
        cfg: { url: `ws://127.0.0.1:${host.port}/coopanion/pet` },
        stateDir: dir,
        discover: false,
      } as never);
      await world.start(new FakeHost() as never);
      await until(() => world.state().connected === true);
      const cached = JSON.parse(readFileSync(join(dir, 'fatfish-bridge.json'), 'utf8')) as { lastGoodPort: number };
      expect(cached.lastGoodPort).toBe(host.port);
      await world.stop();
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A silent TCP listener; anything that connects to it is a sweep in progress. */
  async function sentinel(): Promise<{ port: number; probed: () => boolean; close: () => Promise<void> }> {
    let touched = false;
    const server = createServer();
    server.on('connection', () => { touched = true; });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const { port } = server.address() as AddressInfo;
    return {
      port,
      probed: () => touched,
      close: async () => {
        await new Promise<void>((done) => server.close(() => done()));
      },
    };
  }

  it('skips the startup sweep while a fresh cache dial answers', async () => {
    // Regression for the 0cloud report: the sweep's thousands of loopback connects took a VPN
    // kernel down. A fresh cache makes the first dial the whole story — no sweep at all.
    const dir = mkdtempSync(join(tmpdir(), 'fatfish-cache-'));
    const host = await hostOnFreePort();
    const probe = await sentinel();
    try {
      writeFileSync(join(dir, 'fatfish-bridge.json'), JSON.stringify({ lastGoodPort: host.port, seenAt: Date.now() }));
      const world = new FatfishWorld({ cfg: { url: 'ws://127.0.0.1:1/coopanion/pet' }, stateDir: dir } as never);
      await world.start(new FakeHost() as never);
      await until(() => world.state().connected === true);
      expect(world.state().url).toBe(`ws://127.0.0.1:${host.port}/coopanion/pet`);
      // A sweep crosses the whole ephemeral range in about 2s, so this window covers a probe of
      // the sentinel wherever the range puts it.
      await new Promise((done) => setTimeout(done, 2_600));
      expect(probe.probed()).toBe(false);
      await world.stop();
    } finally {
      await host.close();
      await probe.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 8_000);

  it('still sweeps at startup when nothing is remembered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fatfish-cache-'));
    const probe = await sentinel();
    try {
      const world = new FatfishWorld({ cfg: { url: 'ws://127.0.0.1:1/coopanion/pet' }, stateDir: dir } as never);
      await world.start(new FakeHost() as never);
      await until(probe.probed, 5_000);
      await world.stop();
    } finally {
      await probe.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 8_000);
});

/** A World whose bridge client only records the sessions the handover asks it to create. */
function handoverProbe(): { world: FatfishWorld; made: string[] } {
  const world = new FatfishWorld({ cfg: { url: 'ws://127.0.0.1:1/coopanion/pet' }, discover: false } as never);
  const made: string[] = [];
  (world as unknown as { client: unknown }).client = {
    newSession: async () => {
      made.push('new');
      return { ok: true, session: 'session-new' };
    },
    pick: async () => null,
    say: async () => ({ ok: true }),
  };
  return { world, made };
}

/** The handover decision, called the way `turn-end` calls it. */
const handover = (world: FatfishWorld, turn: number, used?: number, size?: number): Promise<void> =>
  (world as unknown as { maybeHandover(t: number, u?: number, s?: number): Promise<void> }).maybeHandover(turn, used, size);

describe('handing over to a fresh conversation', () => {
  it('ignores a spend figure larger than the window (issue #17)', async () => {
    // A proxied model folds history upstream, so a Host measuring the raw transcript can report
    // 1.36M tokens against a 1M window at a real 12.5%. Handing over on that figure throws away a
    // conversation that had barely started, so an impossible number is not a full context.
    const { world, made } = handoverProbe();
    await handover(world, 38, 1_360_000, 1_000_000);
    expect(made).toEqual([]);
  });

  it('hands over at 90% of a window it can believe', async () => {
    const { world, made } = handoverProbe();
    await handover(world, 1, 950_000, 1_000_000);
    expect(made).toEqual(['new']);
  });

  it('falls back to the turn count when a window arrives without a figure', async () => {
    const { world, made } = handoverProbe();
    await handover(world, 399, undefined, 1_000_000);
    expect(made).toEqual([]);
    await handover(world, 400, undefined, 1_000_000);
    expect(made).toEqual(['new']);
  });

  it('hands each session over at most once (issue #20)', async () => {
    // The Host's auto-follow can yank us back into the same old session after we had already
    // spawned a replacement for it. If the guard is just a boolean the next turn-end on that old
    // session hands it over a second (and third, fourth…) time. Each session id must carry
    // exactly one handover, forever.
    const { world, made } = handoverProbe();
    (world as unknown as { session: string }).session = 'session-A';
    await handover(world, 480, undefined, undefined);
    expect(made).toEqual(['new']);
    // Simulate auto-follow: Host pulls us back to session-A, and handoverStarted was reset when
    // the seed fires. But session-A id is in handedOverSessions, so next turn-end must skip.
    (world as unknown as { session: string; handoverStarted: boolean })
      .session = 'session-A';
    (world as unknown as { handoverStarted: boolean }).handoverStarted = false;
    await handover(world, 481, undefined, undefined);
    expect(made).toEqual(['new']);  // still one; no second handover for session-A
  });

  it('stays on one conversation when autoHandover is off', async () => {
    // The switch disables the overflow check entirely — even at 480 turns with no token figure,
    // maybeHandover must return without creating a new session.
    const world = new FatfishWorld({ cfg: { ...FATFISH_DEFAULTS, autoHandover: false, discover: false } as never });
    const made: string[] = [];
    (world as unknown as { client: unknown }).client = {
      newSession: async () => { made.push('new'); return { ok: true, session: 'session-new' }; },
      pick: async () => null,
      say: async () => ({ ok: true }),
    };
    (world as unknown as { session: string }).session = 'session-old';
    const handoverOnce = handover(world, 480, undefined, undefined);
    await handoverOnce;
    expect(made).toEqual([]);  // no new session, even at 480 turns
  });
});

/** The pending reminder timers of one World, by count. */
const remindTimers = (world: FatfishWorld): number =>
  (world as unknown as { askRemindTimers: NodeJS.Timeout[] }).askRemindTimers.length;

describe('a question the assistant asks (askRemind)', () => {
  it('is spoken as a fixed line and never wakes the bot', async () => {
    const { world, host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'question', text: '要用哪个分支？', callId: 'c1' }));
    }, { askRemind: true, ttsEnabled: false });
    await until(() => remindTimers(world) === 4);
    // The fixed reminder is spoken on a timer; the bot itself hears nothing.
    await new Promise((done) => setTimeout(done, 120));
    expect(notices(host)).toHaveLength(0);
  });

  it('stops the reminder once the answer comes back', async () => {
    const { world } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'question', text: '要用哪个分支？', callId: 'c1' }));
      setTimeout(() => socket.send(JSON.stringify({ t: 'question-end', callId: 'c1' })), 60);
    }, { askRemind: true, ttsEnabled: false });
    await until(() => remindTimers(world) === 4);
    await until(() => remindTimers(world) === 0);
  });

  it('stops the reminder when the next turn starts', async () => {
    const { world } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'question', text: '要用哪个分支？', callId: 'c1' }));
      setTimeout(() => socket.send(JSON.stringify({ t: 'turn-start', turn: 2 })), 60);
    }, { askRemind: true, ttsEnabled: false });
    await until(() => remindTimers(world) === 4);
    await until(() => remindTimers(world) === 0);
  });

  it('is an ordinary notice when askRemind is off', async () => {
    const { world, host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'question', text: '要用哪个分支？', callId: 'c1' }));
    });
    await until(() => notices(host).length >= 1);
    expect(notices(host).join('\n')).toContain('正在等你回答：要用哪个分支？');
    expect(remindTimers(world)).toBe(0);
  });

  it('stays independent of the decisions notice level', async () => {
    const { world, host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'question', text: '要用哪个分支？', callId: 'c1' }));
      socket.send(JSON.stringify({ t: 'approval', name: 'write', reason: '' }));
    }, { notify: 'decisions', askRemind: true, ttsEnabled: false });
    await until(() => notices(host).length >= 1);
    expect(remindTimers(world)).toBe(4);
    // The question was spoken, not pushed; the approval still penetrates the quietest level.
    expect(notices(host)).toHaveLength(1);
    expect(notices(host)[0]).toContain('批准 write');
  });
});

describe('a prompt the person lets the pet answer', () => {
  /** The tool of that name, or a failure that says the switch did not open the door. */
  const tool = (world: FatfishWorld, name: string) => {
    const found = world.tools().find((entry) => entry.name === name);
    expect(found).toBeDefined();
    return found!;
  };

  it('is announced with the request id, and dsh_approve sends the decision back on that id', async () => {
    const { world, host, fromPet } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'request', id: 'req-1', kind: 'approval', tool: 'shell', reason: '写文件' }));
    }, { answerForMe: true, ttsEnabled: false });

    await until(() => notices(host).some((text) => text.includes('req-1')));
    const notice = notices(host).find((text) => text.includes('req-1'))!;
    expect(notice).toContain('shell');
    expect(notice).toContain('写文件');
    expect(notice).toContain('dsh_approve');

    expect(await tool(world, 'dsh_approve').handler({ decision: 'allowed-once' }, {} as never)).toContain('shell');
    await until(() => fromPet.some((entry) => entry.t === 'answer'));
    expect(fromPet.find((entry) => entry.t === 'answer')).toMatchObject({ id: 'req-1', decision: 'allowed-once' });
  });

  it('answers a question with the exact label, and refuses one DSH never offered', async () => {
    const { world, host, fromPet } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({
        t: 'request',
        id: 'req-2',
        kind: 'question',
        questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '甲' }, { label: '乙' }] }],
      }));
    }, { answerForMe: true, ttsEnabled: false });

    await until(() => notices(host).some((text) => text.includes('甲 / 乙')));
    expect(notices(host).join('\n')).toContain('question id：q1');

    const answer = tool(world, 'dsh_answer');
    expect(await answer.handler({ selections: [{ question: 'q1', selected: ['丙'] }] }, {} as never)).toContain('丙');
    expect(fromPet.some((entry) => entry.t === 'answer')).toBe(false);
    expect(await answer.handler({ selections: [{ question: 'q1', selected: ['甲', '乙'] }] }, {} as never)).toContain('只能选一项');

    expect(await answer.handler({ id: 'req-2', selections: [{ question: 'q1', selected: ['乙'] }] }, {} as never)).toContain('1 个问题');
    await until(() => fromPet.some((entry) => entry.t === 'answer'));
    expect(fromPet.find((entry) => entry.t === 'answer')).toMatchObject({ id: 'req-2', answers: [{ id: 'q1', selected: ['乙'] }] });
  });

  it('forgets a prompt once DSH closes it', async () => {
    const { world, host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({ t: 'request', id: 'req-3', kind: 'approval', tool: 'shell' }));
      setTimeout(() => socket.send(JSON.stringify({ t: 'request-end', id: 'req-3', outcome: 'expired' })), 80);
    }, { answerForMe: true, ttsEnabled: false });

    await until(() => notices(host).some((text) => text.includes('req-3')));
    await new Promise((done) => setTimeout(done, 160));
    expect(await tool(world, 'dsh_approve').handler({ decision: 'rejected' }, {} as never)).toContain('没有等你决定');
  });

  it('asks the model to put a 1–3 option question into a pet_ask bubble (issue #18)', async () => {
    const { host } = await withHost((socket, frame) => {
      if (frame.t !== 'hello') return;
      socket.send(JSON.stringify({
        t: 'request',
        id: 'req-bubble',
        kind: 'question',
        questions: [{ id: 'q1', question: '用哪个？', options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }] }],
      }));
      socket.send(JSON.stringify({
        t: 'request',
        id: 'req-many',
        kind: 'question',
        questions: [{ id: 'q2', question: '选哪些？', options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }, { label: '丁' }] }],
      }));
    }, { answerForMe: true, ttsEnabled: false });

    await until(() => notices(host).some((text) => text.includes('req-bubble'))
      && notices(host).some((text) => text.includes('req-many')));
    expect(notices(host).find((text) => text.includes('req-bubble'))).toContain('pet_ask');
    // Four options do not fit the card: no hint, the question goes to the person as before.
    expect(notices(host).find((text) => text.includes('req-many'))).not.toContain('pet_ask');
  });

  it('does not offer the click tools while the switch is off', async () => {
    const { world } = await withHost(undefined, { answerForMe: false, ttsEnabled: false });
    expect(world.tools().some((entry) => entry.name === 'dsh_approve')).toBe(false);
    expect(world.tools().some((entry) => entry.name === 'dsh_answer')).toBe(false);
  });
});
