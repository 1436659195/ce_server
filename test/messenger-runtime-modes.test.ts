import { expect, test } from 'bun:test'
import * as messaging from '../src/cli/bot-runtime/messaging-tools'

test('open tool descriptions let the model compose cross-room messages while preserving Router presentation', () => {
  expect(typeof messaging.messagingTools).toBe('function')
  expect(typeof messaging.messagingInstructions).toBe('function')
  const tools = messaging.messagingTools(true), send = tools.find(tool => tool.name === 'msg_send')!
  expect(send.description).toContain('queued_for_router')
  expect(send.description).not.toContain('isolated context')
  expect(send.description).not.toContain('owner-approved')
  expect(send.inputSchema.properties).not.toHaveProperty('instructionId')
  expect(JSON.stringify(tools)).not.toContain('Do not switch rooms')
  expect(JSON.stringify(tools)).not.toContain('current output disclosure limits')
  const instructions = messaging.messagingInstructions(true)
  expect(instructions).toContain('autonomous')
  expect(instructions).toContain('automation')
  expect(instructions).toContain('Router')
  expect(instructions).toContain('coverageToken')
  expect(instructions).not.toContain('isolated context')
  expect(messaging.messagingTools(false)).toEqual(messaging.MESSAGING_TOOLS)
  expect(messaging.messagingInstructions(false)).toBe(messaging.MESSAGING_INSTRUCTIONS)
  expect(JSON.stringify(messaging.MESSAGING_TOOLS)).toContain('Do not switch rooms')
})
