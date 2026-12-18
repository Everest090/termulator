import { expect, test } from 'bun:test'
import { resolveSessionResponse } from '../src/client/session-response'

test('successful session responses return the token', () => {
  expect(resolveSessionResponse(200, { token: 'session-token' })).toEqual({
    kind: 'token',
    token: 'session-token',
  })
})

test('401 is terminal with the sign-in expired message', () => {
  expect(resolveSessionResponse(401, { error: 'Sign in required.' })).toEqual({
    kind: 'terminal',
    message: 'Your sign-in has expired. Reload the page to sign in again.',
  })
  expect(resolveSessionResponse(401, null)).toEqual({
    kind: 'terminal',
    message: 'Your sign-in has expired. Reload the page to sign in again.',
  })
})

test('429 is terminal and uses the server error or fallback message', () => {
  expect(
    resolveSessionResponse(429, { error: 'Too many requests. Wait a moment and try again.' }),
  ).toEqual({
    kind: 'terminal',
    message: 'Too many requests. Wait a moment and try again.',
  })
  expect(resolveSessionResponse(429, null)).toEqual({
    kind: 'terminal',
    message: 'Could not start a session. Reload the page to try again.',
  })
})

test('503 stays retriable with a visible notice', () => {
  expect(
    resolveSessionResponse(503, { error: 'Could not check request limits. Please try again.' }),
  ).toEqual({
    kind: 'retry',
    notice: 'Could not check request limits. Please try again.',
  })
  expect(resolveSessionResponse(503, null)).toEqual({
    kind: 'retry',
    notice: 'The server is temporarily unavailable. Reconnecting to your session…',
  })
})

test('other failures stay retriable with the default reconnect notice', () => {
  expect(resolveSessionResponse(500, { error: 'The server could not complete this request.' })).toEqual({
    kind: 'retry',
  })
  expect(resolveSessionResponse(200, {})).toEqual({ kind: 'retry' })
  expect(resolveSessionResponse(403, { error: 'Forbidden.' })).toEqual({
    kind: 'terminal',
    message: 'Forbidden.',
  })
})
