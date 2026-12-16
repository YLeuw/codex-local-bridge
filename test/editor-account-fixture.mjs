import assert from 'node:assert/strict';

// Account probes are read-only RPCs on the same socket as the answer.
// Surface the answer separately so tests still check the exact response.
export function accountFixture(socket, user = () => 'synthetic-user') {
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw);
    if (frame.type === 'answer') return socket.emit('answerFrame', raw);
    assert.equal(frame.type, 'request');
    assert.equal(frame.method, 'account/read');
    assert.deepEqual(frame.params, { refreshToken: false });
    socket.send(
      JSON.stringify({
        type: 'reply',
        id: frame.id,
        result: {
          requiresOpenaiAuth: true,
          account: { type: 'chatgpt' },
          userId: user(),
          workspaceRouting: { chatgptAccountId: 'fixture-workspace' }
        }
      })
    );
  });
}
