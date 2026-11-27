import assert from 'node:assert/strict';

// A local carrier boundary, as in the upstream RemoteSessionTools unit tests.
// No DSH install, session, websocket, transport or model is used by this fixture.
export class RemoteTypertGateway {
  constructor(client) { this.client = client; }

  async *open(endpoint, _payload, signal) {
    signal.throwIfAborted();
    assert.equal(endpoint, 'workspace/follow');
    yield { type: 'baseline', value: { items: [{ workspaceId: 'demo', path: '/fixture', title: 'Fixture', sessionIds: ['welcome'] }] } };
  }

  async invoke({ namespace, method, signal }) {
    signal.throwIfAborted();
    assert.equal(`${namespace}/${method}`, 'session/list');
    return { items: [{ sessionId: 'welcome', running: false, blank: false, updatedAt: 1 }] };
  }

  async dispatch(endpoint, { args: { request } }, signal) {
    signal.throwIfAborted();
    assert.equal(endpoint, 'session/prompt');
    assert.equal(request.sessionId, 'welcome');
    assert.equal(request.mode, 'queue');
    assert.match(request.requestId, /^[a-f0-9-]{36}$/);
    await this.client.effect(request.content[0].text);
    return { ok: true, value: { accepted: true } };
  }
}

export function uploadRemoteFile() { throw new Error('File transfer is outside this benchmark'); }
export function downloadRemoteFile() { throw new Error('File transfer is outside this benchmark'); }
