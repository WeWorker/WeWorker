import { describe, expect, it } from 'vitest'
import { conformShellArgs, parseShellWebcliCall, shellQuerySucceeded } from '../api-query-router/shell-webcli-call.js'

describe('shell webcli call detection', () => {
  it('accepts a plain call and an optional JSON object argument', () => {
    expect(parseShellWebcliCall('webcli call example.com.list')).toEqual({ tool: 'example.com.list', args: {} })
    expect(parseShellWebcliCall("webcli call example.com.list '{\"limit\": 2}'"))
      .toEqual({ tool: 'example.com.list', args: { limit: 2 } })
    expect(parseShellWebcliCall("webcli.cmd call example.com.lookup '{\"q\":\"a b\"}'"))
      .toEqual({ tool: 'example.com.lookup', args: { q: 'a b' } })
  })

  it('accepts the --key=value form the agent is told to use', () => {
    // The CLI itself advertises `webcli call <tool> --key=value ...`; JSON literals and
    // booleans keep their type, plain numbers stay strings exactly like the CLI does.
    expect(parseShellWebcliCall('webcli call todo.weoa.com.list-todos --pageSize=100 --pageIndex=1'))
      .toEqual({ tool: 'todo.weoa.com.list-todos', args: { pageSize: '100', pageIndex: '1' } })
    expect(parseShellWebcliCall('webcli call example.com.list --verbose --mode=open --all=true'))
      .toEqual({ tool: 'example.com.list', args: { mode: 'open', all: true } })
    expect(parseShellWebcliCall("webcli call example.com.list --filter='{\"a\":1}'"))
      .toEqual({ tool: 'example.com.list', args: { filter: { a: 1 } } })
    expect(parseShellWebcliCall('webcli call example.com.list --output-format=json --mode=open'))
      .toEqual({ tool: 'example.com.list', args: { mode: 'open' } })
  })

  it('accepts --args, and refuses file-backed or repeated arguments', () => {
    expect(parseShellWebcliCall("webcli call example.com.list --args '{\"limit\":2}' --output-format json"))
      .toEqual({ tool: 'example.com.list', args: { limit: 2 } })
    expect(parseShellWebcliCall("webcli call example.com.list --args='{\"limit\":2}'"))
      .toEqual({ tool: 'example.com.list', args: { limit: 2 } })
    // The shell eats the inner quotes of `--args={"limit":2}`, so it cannot be a JSON payload.
    expect(parseShellWebcliCall('webcli call example.com.list --args={"limit":2}')).toBeNull()
    for (const command of [
      'webcli call example.com.list --args-file=./args.json',
      'webcli call example.com.list --args-file ./args.json',
      'webcli call example.com.list --limit=1 --limit=2',
      "webcli call example.com.list '{\"limit\":1}' --limit=2",
      'webcli call example.com.list --limit=1 {\"limit\":2}',
    ]) {
      expect(parseShellWebcliCall(command), command).toBeNull()
    }
  })

  it('fills declared scalar types the CLI left as strings', () => {
    const parameters = {
      type: 'object',
      properties: {
        pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
        ratio: { type: 'number' },
        includeClosed: { type: 'boolean' },
        mode: { type: 'string', enum: ['open', 'closed'] },
      },
      required: [],
      additionalProperties: false,
    }
    expect(conformShellArgs({ pageSize: '100', ratio: '0.5', includeClosed: 'true', mode: 'open', extra: 'x' }, parameters))
      .toEqual({ pageSize: 100, ratio: 0.5, includeClosed: true, mode: 'open', extra: 'x' })
    // Anything that is not an exact type match stays untouched and is rejected later.
    expect(conformShellArgs({ pageSize: '12abc', ratio: '1e3', includeClosed: 'yes' }, parameters))
      .toEqual({ pageSize: '12abc', ratio: '1e3', includeClosed: 'yes' })
    expect(conformShellArgs({ pageSize: '100' }, {})).toEqual({ pageSize: '100' })
  })

  it('allows output-only flags that cannot change the query target', () => {
    expect(parseShellWebcliCall('webcli call example.com.list --output-format json --verbose'))
      .toEqual({ tool: 'example.com.list', args: {} })
    expect(parseShellWebcliCall('webcli call example.com.list --output=json'))
      .toEqual({ tool: 'example.com.list', args: {} })
  })

  it('rejects shell composition, expansion, redirection and unknown flags', () => {
    for (const command of [
      'webcli call example.com.list && rm -rf /',
      'webcli call example.com.list | head -20',
      'webcli call example.com.list; echo done',
      'webcli call example.com.list > out.json',
      'webcli call example.com.list $(whoami)',
      'webcli call example.com.list `id`',
      'webcli call example.com.list --profile private',
      'webcli call example.com.list "{\\"q\\":\\"$HOME\\"}"',
      'webcli call example.com.list {\"a\":1} {\"b\":2}',
      'webcli call example.com.list not-json',
      'webcli route something',
      'npx webcli call example.com.list',
      'webcli call nodot',
      'webcli call example.com.list\nrm -rf /',
    ]) {
      expect(parseShellWebcliCall(command), command).toBeNull()
    }
  })

  it('ignores non-string commands', () => {
    expect(parseShellWebcliCall(undefined)).toBeNull()
    expect(parseShellWebcliCall({ command: 'webcli call a.b' })).toBeNull()
  })

  it('treats only obviously successful JSON results as success', () => {
    expect(shellQuerySucceeded('{"rows":[],"trace_id":"t"}')).toBe(true)
    expect(shellQuerySucceeded([{ id: 1 }])).toBe(true)
    expect(shellQuerySucceeded('{bad json')).toBe(false)
    expect(shellQuerySucceeded('')).toBe(false)
    expect(shellQuerySucceeded('ok')).toBe(false)
    expect(shellQuerySucceeded('{"error":"auth required"}')).toBe(false)
    expect(shellQuerySucceeded('{"ok":false}')).toBe(false)
    expect(shellQuerySucceeded('{"code":500}')).toBe(false)
    expect(shellQuerySucceeded({ output: '{"rows":[]}', exitCode: 0 })).toBe(true)
    expect(shellQuerySucceeded({ output: '{"rows":[]}', exitCode: 1 })).toBe(false)
    expect(shellQuerySucceeded({ content: [{ type: 'text', text: '{"rows":[]}' }] })).toBe(true)
    expect(shellQuerySucceeded({ content: [{ type: 'text', text: '{"error":"x"}' }] })).toBe(false)
  })

  it('ignores webcli stderr notices the desktop shell merges in front of the JSON', () => {
    // Real turn: the CLI prints an Adapter update notice on stderr, the desktop Shell tool
    // merges stderr into the result string, so the candidate pass saw `[webcli] …` + JSON.
    const merged = [
      '[webcli] adapter docs.weoa.com 1.0.14 → 1.0.15——运行 webcli adapterhub install docs.weoa.com',
      '{',
      '  "current": 1,',
      '  "data": [{ "id": 23941670, "title": "传阅通知" }],',
      '  "ok": true',
      '}',
    ].join('\r\n')
    expect(shellQuerySucceeded(merged)).toBe(true)
    expect(shellQuerySucceeded({ output: merged, exitCode: 0 })).toBe(true)
    expect(shellQuerySucceeded('[WebCLI] 提示\n\n{"rows":[]}')).toBe(true)
    // Notices are only tolerated when the rest is still one JSON document.
    expect(shellQuerySucceeded('warning: something odd\n{"rows":[]}')).toBe(false)
    expect(shellQuerySucceeded('[webcli] adapter a 1 → 2\nnot json')).toBe(false)
    expect(shellQuerySucceeded('[webcli] adapter a 1 → 2\nerror: unauthorized')).toBe(false)
  })
})
