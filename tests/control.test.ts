import assert from "node:assert/strict";
import test from "node:test";
import { AgentControl, parseAgentCommand } from "../src/control.ts";

test("仅接收指定的外部指令，并规范化文字的首尾空白", () => {
  assert.deepEqual(parseAgentCommand('{"op":"say","text":"  你好！  ","mood":"wave"}'), {
    op: "say", text: "你好！", mood: "wave",
  });
  assert.deepEqual(parseAgentCommand('{"op":"card","subject":"  a word  ","explanation":" 含义 ","followup":" 追问 "}'), {
    op: "card", subject: "a word", explanation: "含义", followup: "追问",
  });
  assert.deepEqual(parseAgentCommand('{"op":"card","subject":"一句","explanation":"解释"}'), {
    op: "card", subject: "一句", explanation: "解释",
  });
  assert.deepEqual(parseAgentCommand('{"op":"stop"}'), { op: "stop" });
});

test("unicode 长度按码点计算，并拒绝空内容、无效类型及无效控制字符", () => {
  const encode = JSON.stringify;
  assert.ok(parseAgentCommand(encode({ op: "say", text: "🌊".repeat(40) })));
  assert.equal(parseAgentCommand(encode({ op: "say", text: "🌊".repeat(41) })), undefined);
  assert.ok(parseAgentCommand(encode({ op: "card", subject: "🌊".repeat(60), explanation: "文".repeat(120), followup: "文".repeat(120) })));
  assert.equal(parseAgentCommand(encode({ op: "card", subject: "🌊".repeat(61), explanation: "文" })), undefined);
  assert.equal(parseAgentCommand(encode({ op: "card", subject: "词", explanation: "文".repeat(121) })), undefined);
  assert.equal(parseAgentCommand(encode({ op: "card", subject: "词", explanation: "文", followup: "文".repeat(121) })), undefined);
  for (const text of [" ", "\t", "行\n行", "\ud800", 42, null, {}, ["字"]]) {
    assert.equal(parseAgentCommand(encode({ op: "say", text })), undefined);
  }
});

test("无效 JSON、未知动作、额外字段和越权指令均被拒绝", () => {
  for (const line of [
    null,
    '{',
    '[]',
    'null',
    '{"op":"say","text":"早","mood":"sleep"}',
    '{"op":"say","text":"早","mood":null}',
    '{"op":"say","text":"早","position":[0,0]}',
    '{"op":"say","text":"早","__proto__":{"op":"say"}}',
    '{"op":"card","subject":"词","explanation":"文","followup":" "}',
    '{"op":"stop","close":true}',
    '{"op":"exec","command":"anything"}',
    '{"op":"move","x":0}',
  ]) {
    assert.equal(parseAgentCommand(line), undefined);
  }
});

test("阻止状态下不启动、不排队，后续任务或 stop 可以取消当前外部任务", () => {
  let userBusy = false;
  const events: string[] = [];
  const completions: Array<() => boolean> = [];
  const control = new AgentControl({
    canStart: () => !userBusy,
    start: (task, complete) => { events.push(`start ${task.op}`); completions.push(complete); },
    stop: (kind) => { events.push(`stop ${kind}`); },
  });
  const say = '{"op":"say","text":"早"}';
  const card = '{"op":"card","subject":"词","explanation":"文"}';
  assert.equal(control.receive(say), true);
  userBusy = true;
  assert.equal(control.receive(card), false);
  assert.equal(control.active, "say");
  userBusy = false;
  assert.equal(control.receive(card), true);
  assert.equal(completions[0](), false);
  assert.equal(control.active, "card");
  userBusy = true;
  control.receive('{"op":"stop"}');
  assert.equal(control.active, undefined);
  assert.equal(completions[1](), false);
  assert.deepEqual(events, ["start say", "stop say", "start card", "stop card"]);
});

test("用户接管卡片后，外部 stop 不得干预，旧任务的完成通知失效", () => {
  let userReading = false;
  let stopped = 0;
  let complete!: () => boolean;
  const control = new AgentControl({
    canStart: () => !userReading,
    start: (_task, finish) => { complete = finish; },
    stop: () => { stopped += 1; },
  });
  control.receive('{"op":"card","subject":"词","explanation":"文"}');
  control.takeOverCard();
  userReading = true;
  control.receive('{"op":"stop"}');
  assert.equal(stopped, 0);
  assert.equal(complete(), false);
  assert.equal(control.receive('{"op":"say","text":"早"}'), false);
  userReading = false;
  assert.equal(control.receive('{"op":"say","text":"早"}'), true);
  assert.equal(complete(), true);
  assert.equal(control.active, undefined);
  control.receive('{"op":"stop"}');
  assert.equal(stopped, 0);
});
