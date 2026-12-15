import { fork } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { sessionProof, approvalProof } from '../agent-transport.js';
import { businessDigest } from '../call-identity.js';

// Host-side example. Keep the entry, environment, identities, signing service
// and approval callback in application code outside the model's control.
export function launchToolClient({ entry, action, principal, sign, confirm, env }) {
  if (!isAbsolute(entry) || !['search', 'describe', 'status', 'call', 'serve-mcp'].includes(action)
    || typeof sign !== 'function') throw new Error('Invalid launcher configuration.');
  const { agentId, accountId, sessionId } = principal;
  const identity = Object.freeze({ agentId, accountId, sessionId });
  const argv = action === 'serve-mcp' ? [action] : ['tools', action];
  const child = fork(entry, argv, { env, execArgv: [], silent: true, windowsHide: true });
  let authenticated = false;
  const reply = message => { if (child.connected) child.send(message, () => {}); };
  const seen = new Set();
  async function receive(message) {
    const { challenge, type } = message || {};
    if (!/^[a-f0-9]{64}$/.test(challenge)) return;
    if (type === 'webcli:challenge' && !authenticated) {
      const signature = await sign(sessionProof({ ...identity, challenge }));
      authenticated = true;
      reply({ ...identity, signature: signature.toString('base64') });
    } else if (type === 'webcli:confirm' && authenticated) {
      const answer = { type: 'webcli:approval', challenge };
      if (!confirm || message.agentId !== agentId || message.accountId !== accountId ||
          message.sessionId !== sessionId || seen.has(message.requestId) ||
          businessDigest(message.args) !== message.argsDigest) return reply(answer);
      seen.add(message.requestId);
      const proof = approvalProof(message);
      // Present the exact normalized arguments in a trusted host UI.
      // Returning anything other than an explicit true denies the request.
      if (await confirm(structuredClone(message)) === true && child.connected) {
        answer.signature = (await sign(proof)).toString('base64');
      }
      reply(answer);
    }
  }
  child.on('message', message => {
    receive(message).catch(() => { if (child.connected) child.disconnect(); });
  });
  return child;
}
