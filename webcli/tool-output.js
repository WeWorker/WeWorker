// Apply only to model-facing results, never to the host's credential exchange
// or provider arguments. Match credential names, not arbitrary "token" suffixes
// (pageToken, nextToken and tokenCount are ordinary business fields).
const hidden = '[REDACTED]';
const sensitive = name => /^(?:(?:proxy)?authorization|(?:set)?cookies?|(?:api|xapi|client|cliapi|clisecret|private)key|(?:client|api)?secret|pass(?:word|wd)|(?:access|refresh|auth|xauth|id|csrf|xsrf|session|bearer|xcsrf|xxsrf)?token|(?:j)?sessionid)$/i
  .test(name.replace(/[-_]/g, ''));

export function sanitizeToolOutput(value, { sessionId, hostToken, env = process.env } = {}) {
  const secrets = [hostToken, env.WEBCLI_HOST_TOKEN, env.WEBCLI_MODE_TOKEN, env.WEBCLI_TARGET_TOKEN, sessionId]
    .filter(item => typeof item === 'string' && item);
  const clean = text => {
    for (const secret of secrets) {
      if (text === secret) return hidden;
      if (secret.length >= 8) text = text.replaceAll(secret, hidden);
    }
    return text
      .replace(/\bBearer[ \t]+[a-z0-9._~+/=-]+/gi, 'Bearer ' + hidden)
      .replace(/\bBasic[ \t]+([a-z0-9+/]+=*)/gi, (match, encoded) =>
        Buffer.from(encoded, 'base64').includes(58) ? 'Basic ' + hidden : match)
      .replace(/("([^"\\\r\n]{1,48})"\s*:\s*)"(?:[^"\\]|\\.)*"/g,
        (match, prefix, name) => sensitive(name) ? prefix + '"' + hidden + '"' : match)
      .replace(/(\b(?:api[_-]?key|(?:access|refresh|auth|session|csrf|xsrf)?[_-]?token|(?:j)?session[_-]?id|password|secret)=)[^&\s"'<>;]+/gi, '$1' + hidden)
      .replace(/(\b(?:set-cookie|cookie|authorization):[ \t]*)[^\r\n]+/gi, '$1' + hidden)
      .replace(/(?:[a-z]:[\\/]+Users[\\/]+|(?<![\w./])\/(?:Users|home)\/)[^\r\n"'<>|]*/gi, hidden);
  };
  const visit = (item, redact = false) => {
    if (item == null || item === '' || typeof item === 'boolean') return item;
    if (Array.isArray(item)) return item.map(child => visit(child, redact));
    if (typeof item !== 'object') return redact ? hidden : typeof item === 'string' ? clean(item) : item;
    const header = typeof item.name === 'string' && sensitive(item.name);
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [
      clean(key),
      visit(child, redact || sensitive(key) || (header && key === 'value')),
    ]));
  };
  return visit(value);
}
