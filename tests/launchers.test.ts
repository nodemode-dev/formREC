/**
 * The Form family's launcher scripts at the root, for the client (web/) and for the server (scripts/): each shell
 * script has a twin .bat, parses, is executable and answers its help; the root script refuses an unknown command.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const SHELL = ['formrec', 'formrec_oc_install', 'build_app', 'web/boot_frontend', 'web/oc_install', 'scripts/boot_backend', 'scripts/oc_install']

describe('launcher scripts', () => {
  it.each(SHELL)('%s parses, is executable and has a .bat twin', (file) => {
    const full = path.join(ROOT, file)
    expect(readFileSync(full, 'utf8').startsWith('#!/usr/bin/env bash\n')).toBe(true)
    accessSync(full, constants.X_OK)
    execFileSync('bash', ['-n', full])
    const bat = readFileSync(`${full}.bat`, 'utf8')
    expect(bat.startsWith('@echo off')).toBe(true)
  })

  it('formrec lists its commands, and refuses one it does not have', () => {
    const help = execFileSync(path.join(ROOT, 'formrec'), ['help'], { encoding: 'utf8' })
    for (const word of ['install', 'backend', 'frontend', 'build', 'serve', 'mcp', 'agents', 'relay', 'test', 'lint']) expect(help).toContain(word)
    const bad = spawnSync(path.join(ROOT, 'formrec'), ['no-such-command'], { encoding: 'utf8' })
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('unknown command')
  })

  it('build_app explains its steps and options', () => {
    const help = execFileSync(path.join(ROOT, 'build_app'), ['--help'], { encoding: 'utf8' })
    expect(help).toContain('--server-only')
    expect(help).toContain('setup/build_release')
    expect(spawnSync(path.join(ROOT, 'build_app'), ['--no-such-option']).status).toBe(2)
  })

  it('.bat files check out with Windows line endings', () => {
    expect(readFileSync(path.join(ROOT, '.gitattributes'), 'utf8')).toContain('*.bat text eol=crlf')
  })
})
