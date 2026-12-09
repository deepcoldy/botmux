#!/usr/bin/env node

import readline from 'node:readline';

const protocol = 'botmux.remote-runner';
const version = 1;
const state = { version, provider: 'outbound-test', generation: 1, remoteSessionId: 'outbound-test-session' };
let status = 'starting';
let activeTurn;
let expectedResults = 0;
const results = [];

function emit(event) {
  process.stdout.write(`${JSON.stringify({ protocol, version, ...event })}\n`);
}

function outbound(
  operationId,
  turnId,
  content,
  mention = 'none',
  mentions = undefined,
  responseKind = 'progress',
) {
  emit({
    type: 'outbound_message',
    operationId,
    turnId,
    generation: 1,
    content,
    responseKind,
    mention,
    ...(mentions ? { mentions } : {}),
  });
}

function emitLongTurnMessage(index, turnId) {
  emit({
    type: 'outbound_message',
    operationId: `operation-${index}`,
    turnId,
    generation: 1,
    content: `payload ${index}`,
    responseKind: 'progress',
    mention: 'none',
    ...(index >= 10 ? {
      images: [{
        name: `proof-${index}.png`,
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
      }],
    } : {}),
  });
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const command = JSON.parse(line);
  if (command.type === 'hello') {
    emit({
      type: 'hello', requestId: command.requestId, provider: 'outbound-test',
      capabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'outbound_message', 'outbound_message_explicit_mention', 'outbound_message_final',
      ],
    });
    return;
  }
  if (command.type === 'start') {
    status = 'ready';
    emit({ type: 'ready', requestId: command.requestId, state });
    return;
  }
  if (command.type === 'turn') {
    status = 'busy';
    activeTurn = command;
    results.length = 0;
    emit({ type: 'status', requestId: command.requestId, status });
    if (command.content === 'duplicate') {
      expectedResults = 2;
      outbound('same-operation', command.turnId, 'same payload');
      outbound('same-operation', command.turnId, 'same payload');
    } else if (command.content === 'conflict') {
      expectedResults = 2;
      outbound('same-operation', command.turnId, 'first payload');
      outbound('same-operation', command.turnId, 'changed payload');
    } else if (command.content === 'mention-conflict') {
      expectedResults = 2;
      outbound('same-operation', command.turnId, 'same payload', 'explicit', ['ou_first:First']);
      outbound('same-operation', command.turnId, 'same payload', 'explicit', ['ou_second:Second']);
    } else if (command.content === 'long-turn') {
      expectedResults = 15;
      emitLongTurnMessage(0, command.turnId);
    } else if (command.content === 'final-outbound') {
      expectedResults = 1;
      outbound(
        'final-operation', command.turnId, 'final payload',
        'explicit', ['ou_target:Target'], 'final',
      );
    }
    return;
  }
  if (command.type === 'outbound_message_result') {
    results.push({ operationId: command.operationId, result: command.result });
    if (results.length === expectedResults) {
      status = 'ready';
      emit({ type: 'final', turnId: activeTurn.turnId, content: JSON.stringify(results) });
      activeTurn = undefined;
    } else if (activeTurn.content === 'long-turn') {
      emitLongTurnMessage(results.length, activeTurn.turnId);
    }
    return;
  }
  if (command.type === 'cancel') {
    status = 'closed';
    emit({ type: 'status', requestId: command.requestId, status });
    return;
  }
  if (command.type === 'detach') {
    status = 'detached';
    emit({ type: 'status', requestId: command.requestId, status });
    return;
  }
  if (command.type === 'reattach') {
    status = 'ready';
    emit({ type: 'status', requestId: command.requestId, status });
    return;
  }
  if (command.type === 'status') {
    emit({ type: 'status', requestId: command.requestId, status });
  }
});
