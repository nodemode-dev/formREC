/**
 * Starting an agent client's command on Windows (src/agents/win-launch.ts), tested through the argument builder with a
 * stand-in file system, so it runs on any operating system. An npm `.cmd` shim is resolved to the program it wraps and
 * run without cmd.exe; when cmd.exe is still needed, an argument holding a character cmd.exe treats specially is refused.
 */
import { describe, expect, it } from 'vitest'
import { cmdLaunch, launchArgv, LaunchRefused, shimTarget, type LaunchEnv } from '../src/agents/win-launch.js'

const DIR = 'C:\\Users\\me\\AppData\\Roaming\\npm'
const SHIM = `${DIR}\\claude.cmd`
const SCRIPT = `${DIR}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`
const EXE = `${DIR}\\node_modules\\tool\\bin\\tool.exe`

const nodeShim = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
].join('\r\n')
const exeShim = '@ECHO off\r\n"%~dp0\\node_modules\\tool\\bin\\tool.exe"   %*\r\n'

function fake(files: Record<string, string>, extra: Partial<LaunchEnv> = {}): LaunchEnv {
  return {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    exists: (f) => f in files,
    read: (f) => files[f],
    which: (b) => (b === 'node' ? 'C:\\Program Files\\nodejs\\node.exe' : undefined),
    ...extra,
  }
}

describe('resolving an npm shim', () => {
  it('finds the Node script a shim runs', () => {
    expect(shimTarget(nodeShim, DIR)).toBe(SCRIPT)
  })

  it('finds the program an exe shim runs', () => {
    expect(shimTarget(exeShim, DIR)).toBe(EXE)
  })

  it('does not follow a shim to a program outside its folder', () => {
    expect(shimTarget('"%~dp0\\..\\..\\elsewhere\\x.exe" %*\r\n', DIR)).toBeUndefined()
  })

  it('runs a Node shim with Node and an argument list, keeping special characters literal', () => {
    const args = ['mcp', 'add', 'a & b', '100%', '(x)', 'say "hi"!']
    const launch = launchArgv(SHIM, args, fake({ [SHIM]: nodeShim, [SCRIPT]: '' }))
    expect(launch).toEqual({ command: 'C:\\Program Files\\nodejs\\node.exe', args: [SCRIPT, ...args], verbatim: false })
  })

  it('prefers the node.exe next to the shim', () => {
    const local = `${DIR}\\node.exe`
    const launch = launchArgv(SHIM, ['mcp'], fake({ [SHIM]: nodeShim, [SCRIPT]: '', [local]: '' }))
    expect(launch.command).toBe(local)
  })

  it('runs an exe shim\'s program directly', () => {
    const launch = launchArgv(`${DIR}\\tool.cmd`, ['a|b'], fake({ [`${DIR}\\tool.cmd`]: exeShim, [EXE]: '' }))
    expect(launch).toEqual({ command: EXE, args: ['a|b'], verbatim: false })
  })

  it('leaves a program that is not a shim, and every other platform, alone', () => {
    expect(launchArgv('C:\\bin\\claude.exe', ['a & b'], fake({}))).toEqual({ command: 'C:\\bin\\claude.exe', args: ['a & b'], verbatim: false })
    expect(launchArgv('/usr/local/bin/claude', ['a & b'], fake({}, { platform: 'linux' }))).toEqual({ command: '/usr/local/bin/claude', args: ['a & b'], verbatim: false })
  })
})

describe('through cmd.exe', () => {
  it('falls back to cmd.exe for a shim it cannot resolve, quoting every word', () => {
    const launch = launchArgv(SHIM, ['mcp', 'add', 'C:\\Program Files\\x y.exe'], fake({ [SHIM]: '@echo off\r\nsomething %*\r\n' }))
    expect(launch).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', `""${SHIM}" "mcp" "add" "C:\\Program Files\\x y.exe""`],
      verbatim: true,
    })
  })

  it('falls back when the wrapped script is missing or Node is not found', () => {
    expect(launchArgv(SHIM, ['mcp'], fake({ [SHIM]: nodeShim })).verbatim).toBe(true)
    expect(launchArgv(SHIM, ['mcp'], fake({ [SHIM]: nodeShim, [SCRIPT]: '' }, { which: () => undefined })).verbatim).toBe(true)
  })

  it.each(['a&b', 'a|b', 'a<b', 'a>b', 'a^b', '(a)', 'a!', '50%', 'say "hi"', 'nospace&', 'line\nbreak', 'tab\there', 'bell\u0007', 'del\u007f', 'nul\u0000'])(
    'refuses the argument %j, with or without spaces',
    (arg) => {
      expect(() => cmdLaunch(SHIM, ['mcp', arg], {})).toThrow(LaunchRefused)
      expect(() => launchArgv(SHIM, [arg], fake({}))).toThrow(/stdin or a file/)
    },
  )

  it('accepts plain arguments with spaces, colons and slashes', () => {
    expect(() => cmdLaunch(SHIM, ['mcp', 'add', '--scope', 'user', 'Authorization: Bearer abc-123_x', 'http://127.0.0.1:8775/mcp', 'C:\\a b\\c'], {})).not.toThrow()
  })

  it('uses cmd.exe when ComSpec is not set', () => {
    expect(cmdLaunch(SHIM, [], {}).command).toBe('cmd.exe')
  })

  it('refuses a program path cmd.exe would read as syntax', () => {
    expect(() => cmdLaunch('C:\\a&b\\claude.cmd', [], {})).toThrow(LaunchRefused)
    expect(() => cmdLaunch('C:\\Program Files (x86)\\npm\\claude.cmd', [], {})).not.toThrow()
  })
})
